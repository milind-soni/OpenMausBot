// A Cloud home behind a hosting proxy that rewrites the Host header (OMB_CLOUD_EDGE_HOST_REWRITTEN): the real edge config, as the
// launcher starts it, between a small proxy of that kind and the server from source. Needs a Caddy, as cloud-home.test.ts
// does (OMB_CADDY_BIN or one on the PATH); the image's workflow runs the same visits against the real image.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signedPairing, startRewritingProxy, visit, visitThroughProxy, wrongPairing } from "../scripts/testing/edge-host-check.mjs";
import { cloudHomeConfiguration } from "./cloud-home.ts";
import { cloudHomeChildEnvironments, edgeHostRule } from "./cloud-home-start.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const NAME = "home.example.test";
const secret = randomBytes(32).toString("base64url");
const contract: NodeJS.ProcessEnv = {
  OMB_CLOUD_ROLE: "home", OMB_CLOUD_MACHINE_ID: "3f9c2a4e-8b1d-4c6e-9a7f-2d5e8c1b0a93", OMB_CLOUD_ADMIN_URL: "https://cloud.example.test",
  OMB_CLOUD_BOOTSTRAP_SECRET: secret, OMB_PUBLIC_URL: `https://${NAME}`,
};
const behindProxy = { OMB_CLOUD_TRUSTED_PROXIES: "private_ranges", OMB_CLOUD_CLIENT_IP_HEADER: "CF-Connecting-IP", OMB_CLOUD_EDGE_HOST_REWRITTEN: "1" };
/** The rule for a test whose proxy stands on this very machine: it connects from the machine's own address and in on loopback,
 * both refused by design, so those two parts are taken out. The image's workflow tries the rule whole. */
const ruleForLocalProxy = (host = NAME) => {
  const rule = edgeHostRule(behindProxy, host, []), without = rule.replace(" || {http.request.local.host}.startsWith('127.')", "");
  expect(without).not.toBe(rule);
  return without;
};
const edgeEnvironment = (env: NodeJS.ProcessEnv) => cloudHomeChildEnvironments(cloudHomeConfiguration({ ...contract, ...env })!, { ...contract, PATH: "/usr/bin:/bin", ...env }, "/data").edge;

it("writes the rule only when it is asked for, and refuses settings it does not go with", () => {
  for (const off of [{}, { OMB_CLOUD_EDGE_HOST_REWRITTEN: "0" }, { OMB_CLOUD_EDGE_HOST_REWRITTEN: "" }]) {
    expect(edgeHostRule({ ...behindProxy, OMB_CLOUD_EDGE_HOST_REWRITTEN: undefined, ...off }, NAME)).toBe("");
    expect(edgeEnvironment(off)).not.toHaveProperty("OMB_CLOUD_EDGE_HOST_RULE");
  }
  expect(edgeEnvironment({ FLY_APP_NAME: "omb-u-1a2b3c4d5e6f" })).not.toHaveProperty("OMB_CLOUD_EDGE_HOST_RULE");
  // The rule is the launcher's own to write, never taken from outside.
  expect(edgeEnvironment({ OMB_CLOUD_EDGE_HOST_RULE: "respond 200" })).not.toHaveProperty("OMB_CLOUD_EDGE_HOST_RULE");
  expect(edgeEnvironment(behindProxy).OMB_CLOUD_EDGE_HOST_RULE).toBe(edgeHostRule(behindProxy, NAME));
  expect(edgeHostRule(behindProxy, NAME, ["10.1.2.3", "fd00::5", "') || true"])).toBe([
    "@fromHere expression `remote_ip('127.0.0.0/8', '::1', '10.1.2.3', 'fd00::5') || {http.request.remote.host} == {http.request.local.host} || {http.request.local.host}.startsWith('127.') || {http.request.local.host} == '::1'`",
    "vars @fromHere client_ip {remote_host}",
    "@hostRewritten {", "\tremote_ip private_ranges", "\theader CF-Connecting-IP *", "\texpression `{client_ip} != {remote_host}`", "}",
    `request_header @hostRewritten Host ${NAME}`,
  ].join("\n"));
  // The public address's port stays, as in a browser's own Origin; the host rules compare the name alone.
  const withPort = edgeEnvironment({ ...behindProxy, OMB_PUBLIC_URL: `https://${NAME}:8443` });
  expect(withPort.OMB_CLOUD_EDGE_HOST_RULE).toMatch(/\nrequest_header @hostRewritten Host home\.example\.test:8443$/);
  expect(withPort.OMB_CLOUD_PUBLIC_HOST).toBe(NAME);
  expect(() => edgeHostRule({ ...behindProxy, OMB_CLOUD_EDGE_HOST_REWRITTEN: "yes" }, NAME)).toThrow(/must be 1/);
  expect(() => edgeHostRule({ OMB_CLOUD_EDGE_HOST_REWRITTEN: "1" }, NAME)).toThrow(/needs OMB_CLOUD_TRUSTED_PROXIES/);
  expect(() => edgeHostRule({ ...behindProxy, OMB_CLOUD_EDGE_TLS: "1" }, NAME)).toThrow(/not with OMB_CLOUD_EDGE_TLS/);
  expect(() => edgeHostRule({ ...behindProxy, OMB_CLOUD_TUNNEL_TOKEN: "t".repeat(40) }, NAME)).toThrow(/not with/);
  expect(() => edgeEnvironment({ FLY_APP_NAME: "omb-u-1a2b3c4d5e6f", OMB_CLOUD_EDGE_HOST_REWRITTEN: "1" })).toThrow(/own server/);
});

const caddyBin = process.env.OMB_CADDY_BIN || (spawnSync("caddy", ["version"], { stdio: "ignore" }).status === 0 ? "caddy" : "");
/** This machine's own address on a private network: where the test's proxy, and in another test a bot, connects from. */
const lan = Object.values(networkInterfaces()).flat().find((entry) => entry?.family === "IPv4" && !entry.internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(entry.address))?.address;

describe.skipIf(!caddyBin)("the real edge", () => {
  const children: ChildProcess[] = [], closers: (() => Promise<unknown>)[] = [];
  let home = "", serverPort = 0, log = "";

  const answers = async (port: number, child: ChildProcess) => {
    for (const deadline = Date.now() + 60_000; ;) {
      if (child.exitCode !== null) throw new Error(`exited:\n${log}`);
      if (await visit({ port }, "GET", "/api/health").then((answer) => answer.status === 200, () => false)) return;
      if (Date.now() > deadline) throw new Error(`never answered:\n${log}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  const start = (command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string) => {
    const child = spawn(command, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.on("data", (chunk) => { log += chunk; });
    child.stderr?.on("data", (chunk) => { log += chunk; });
    children.push(child);
    return child;
  };
  /** The shipped config with only its ports moved, and its environment as the launcher writes it. */
  const edgeFiles = (dir: string, port: number) => {
    mkdirSync(dir, { recursive: true });
    const shipped = (name: string) => readFileSync(join(SERVER_DIR, "../deploy/fly", name), "utf8");
    writeFileSync(join(dir, "Caddyfile"), shipped("Caddyfile").replace(/^:8080 /m, `:${port} `));
    writeFileSync(join(dir, "edge-routes.caddy"), shipped("edge-routes.caddy").replaceAll("127.0.0.1:8799", `127.0.0.1:${serverPort}`).replaceAll("127.0.0.1:8800", `127.0.0.1:${serverPort + 1}`));
  };
  const startEdge = async (env: NodeJS.ProcessEnv) => {
    const port = await freePortBlock([0]), dir = join(home, `edge-${port}`);
    edgeFiles(dir, port);
    await answers(port, start(caddyBin, ["run", "--config", join(dir, "Caddyfile"), "--adapter", "caddyfile"],
      { ...env, HOME: dir, XDG_DATA_HOME: join(dir, "data"), XDG_CONFIG_HOME: join(dir, "config") }));
    return port;
  };
  const throughProxy = async (port: number, namesClient = true) => {
    const proxy = await startRewritingProxy({ host: "127.0.0.1", port, localAddress: lan, namesClient });
    closers.push(proxy.close);
    return { port: proxy.port };
  };

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-edge-host-"));
    const dataDir = join(home, ".openmausbot");
    mkdirSync(dataDir);
    mkdirSync(join(home, "web"));
    writeFileSync(join(home, "web", "index.html"), "<!doctype html><title>MausBot</title>");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({
      instances: Object.fromEntries(["claude", "codex", "cursor", "githubCopilot", "openaiCompat", "qwen", "hermes", "pi"].map((id) => [id, { driver: "not-a-real-driver" }])),
    }));
    serverPort = await freePortBlock([0, 1]);
    const offline = `data:text/javascript,${encodeURIComponent('globalThis.fetch = async () => new Response("offline fixture", { status: 503 });')}`;
    await answers(serverPort, start(process.execPath, ["--import", offline, join(SERVER_DIR, "index.ts")], {
      PATH: process.env.PATH, HOME: home, OMB_DATA_DIR: dataDir, OMB_PORT: String(serverPort), OMB_WEBHOOK_PORT: String(serverPort + 1), OMB_STATIC_DIR: join(home, "web"),
      OMB_WEBHOOK_PUBLIC_URL: `https://${NAME}`, OMB_BOT_BOX: "0", ...contract,
    }, join(SERVER_DIR, "..")));
  }, 90_000);

  afterAll(async () => {
    for (const close of closers) await close();
    for (const child of children) { child.kill("SIGTERM"); await waitForExit(child, 10_000); }
    if (home) await removeTempDir(home);
  }, 60_000);

  it("is the same config, byte for byte, while the setting is unset", () => {
    const routes = readFileSync(join(SERVER_DIR, "../deploy/fly/edge-routes.caddy"), "utf8");
    expect(routes.match(/^\{\$OMB_CLOUD_EDGE_HOST_RULE\}$/gm)).toHaveLength(1);
    const adapt = (config: string, text: string) => {
      const dir = mkdtempSync(join(home, "adapt-"));
      copyFileSync(join(SERVER_DIR, "../deploy/fly", config), join(dir, config));
      writeFileSync(join(dir, "edge-routes.caddy"), text);
      const result = spawnSync(caddyBin, ["adapt", "--config", join(dir, config), "--adapter", "caddyfile"],
        { encoding: "utf8", env: { ...edgeEnvironment({}), HOME: dir, OMB_CLOUD_EDGE_STORAGE: "/edge", OMB_CLOUD_EDGE_CERT_ISSUERS: "" } });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toMatch(/not formatted/);
      return result.stdout;
    };
    for (const config of ["Caddyfile", "Caddyfile.tls", "Caddyfile.tunnel"]) {
      expect(adapt(config, routes), config).toBe(adapt(config, routes.replace("{$OMB_CLOUD_EDGE_HOST_RULE}\n", "")));
    }
  });

  it.skipIf(!lan)("answers a page, pairing, sign-in, webhook, upload, event stream and WebSocket through the proxy", async () => {
    const env = { ...edgeEnvironment(behindProxy), OMB_CLOUD_EDGE_HOST_RULE: ruleForLocalProxy() };
    const edge = await startEdge(env), through = await throughProxy(edge);
    const passed = await visitThroughProxy({ port: through.port, name: NAME, secret });
    expect(passed).toEqual(expect.arrayContaining(["a page", "a signed pairing", "a sign-in sets a Secure cookie", "a webhook", "a 3 MB upload", "the event stream, not held back", "a WebSocket"]));
    expect(log).toContain("from 198.51.100.7");
    expect(log).not.toMatch(/from 192\.0\.2\./);
    // The proxy's own check of the machine names no client, and gets no page.
    const nameless = await throughProxy(edge, false);
    expect((await visit(nameless, "GET", "/")).status).toBe(403);
    expect((await visit(nameless, "GET", "/api/health")).status).toBe(200);
  }, 60_000);

  it.skipIf(!lan)("keeps the public address's port, so the home's own page passes the origin check", async () => {
    const address = `${NAME}:8443`, origin = `https://${address}`;
    const edge = await startEdge({ ...edgeEnvironment({ ...behindProxy, OMB_PUBLIC_URL: origin }), OMB_CLOUD_EDGE_HOST_RULE: ruleForLocalProxy(address) });
    const through = await throughProxy(edge);
    const window = await visit(through, "POST", "/api/cloud/pairing", signedPairing(secret));
    const signedIn = await visit(through, "POST", "/api/auth/pair", { headers: { "content-type": "application/json", origin }, body: JSON.stringify({ code: window.json.code, cookie: true }) });
    const cookie = String(signedIn.headers["set-cookie"]).split(";")[0]!;
    const change = (from: string) => visit(through, "POST", "/api/files?name=port.bin", { headers: { cookie, origin: from, "content-type": "application/octet-stream" }, body: "port" });
    expect((await change(origin)).status).toBe(201);
    expect((await change(`https://${NAME}`)).status).toBe(403);
  }, 60_000);

  it.skipIf(!lan)("refuses a wrong name from an address the machine got after its start, to loopback and to itself", async () => {
    const edge = await startEdge({ ...edgeEnvironment(behindProxy), OMB_CLOUD_EDGE_HOST_RULE: edgeHostRule(behindProxy, NAME, []) });
    for (const host of ["127.0.0.1", lan!]) {
      expect((await visit({ port: edge, host, localAddress: lan }, "GET", "/", { headers: { host: "elsewhere.example.test", "cf-connecting-ip": "203.0.113.50" } })).status, host).toBe(403);
    }
  }, 60_000);

  it("refuses a wrong name from the machine itself, whatever client it names, and counts it as itself", async () => {
    const edge = await startEdge(edgeEnvironment(behindProxy));
    // Loopback; the machine's own address to itself; and that address to loopback, which only the list from the start knows.
    const local = [{ port: edge }, ...(lan ? [{ port: edge, host: lan }, { port: edge, localAddress: lan }] : [])];
    for (const at of local) {
      const named = { "cf-connecting-ip": "203.0.113.50" };
      for (const host of ["elsewhere.example.test", "10.20.30.40:8080"]) {
        expect((await visit(at, "GET", "/", { headers: { host } })).status, JSON.stringify(at)).toBe(403);
        expect((await visit(at, "GET", "/", { headers: { host, ...named } })).status, JSON.stringify(at)).toBe(403);
      }
      // By the public name it is a visitor nobody knows, as before.
      expect([401, 403]).toContain((await visit(at, "GET", "/api/bots", { headers: { host: NAME, ...named } })).status);
    }
    // A new name for each try buys it nothing.
    const tries: number[] = [];
    for (let i = 0; i < 11; i++) tries.push(await wrongPairing({ port: edge }, { host: NAME, "cf-connecting-ip": `203.0.113.${100 + i}` }));
    expect(tries).toEqual([...Array.from({ length: 10 }, () => 401), 429]);
    expect(log).not.toContain("from 203.0.113.1");
  }, 60_000);

  it.skipIf(!lan)("still refuses every page behind such a proxy while the setting is unset", async () => {
    const { OMB_CLOUD_EDGE_HOST_REWRITTEN: _, ...unset } = behindProxy;
    const through = await throughProxy(await startEdge(edgeEnvironment(unset)));
    expect((await visit(through, "GET", "/")).status).toBe(403);
    expect((await visit(through, "GET", "/api/health")).status).toBe(200);
  }, 60_000);
});
