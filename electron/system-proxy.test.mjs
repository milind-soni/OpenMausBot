// A Mac whose internet goes through a proxy set in System Settings: the server reaches HTTPS sites through it too.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cidrAsRange, createSystemNetworkFetch, createSystemProxyCache, macProxyFromScutil, systemProxyEnvironment } from "./system-proxy.mjs";

const SCUTIL = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
  }
  FTPPassive : 1
  HTTPEnable : 1
  HTTPPort : 1082
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 1082
  HTTPSProxy : 127.0.0.1
  __SCOPED__ : <dictionary> {
    en0 : <dictionary> {
      HTTPSEnable : 1
      HTTPSPort : 9999
      HTTPSProxy : 10.0.0.9
    }
  }
}
`;

const read = (output) => async () => output;

describe("the Mac's system proxy", () => {
  it("reads the HTTPS proxy and its exceptions from the top level only", () => {
    expect(macProxyFromScutil(SCUTIL)).toEqual({ https: "http://127.0.0.1:1082", exceptions: ["*.local", "169.254/16"] });
  });

  it("finds none when the HTTPS proxy is off, half set or the output is empty", () => {
    expect(macProxyFromScutil(SCUTIL.replace("HTTPSEnable : 1\n  HTTPSPort", "HTTPSEnable : 0\n  HTTPSPort"))).toBeNull();
    expect(macProxyFromScutil("<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 8080\n}\n")).toBeNull();
    expect(macProxyFromScutil("")).toBeNull();
  });

  it("brackets an IPv6 proxy host", () => {
    expect(macProxyFromScutil("<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 8080\n  HTTPSProxy : ::1\n}\n")?.https).toBe("http://[::1]:8080");
  });

  it("gives the server the proxy, its exceptions and loopback on a Mac with none set in the environment", async () => {
    expect(await systemProxyEnvironment({ platform: "darwin", env: {}, read: read(SCUTIL) })).toEqual({
      HTTPS_PROXY: "http://127.0.0.1:1082",
      https_proxy: "http://127.0.0.1:1082",
      NO_PROXY: "*.local,169.254.0.0-169.254.255.255,localhost,127.0.0.1,::1,[::1]",
      no_proxy: "*.local,169.254.0.0-169.254.255.255,localhost,127.0.0.1,::1,[::1]",
      NODE_USE_ENV_PROXY: "1",
    });
  });

  it("keeps the hosts a NO_PROXY in the environment already skips", async () => {
    const env = await systemProxyEnvironment({ platform: "darwin", env: { no_proxy: "intranet.example, localhost" }, read: read(SCUTIL) });
    expect(env.NO_PROXY).toBe("intranet.example,localhost,*.local,169.254.0.0-169.254.255.255,127.0.0.1,::1,[::1]");
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it("never touches a proxy already set in the environment, in any case", async () => {
    for (const name of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) {
      expect(await systemProxyEnvironment({ platform: "darwin", env: { [name]: "http://corp:3128" }, read: read(SCUTIL) })).toEqual({});
    }
  });

  it("changes nothing off a Mac, without a system proxy or when scutil fails", async () => {
    expect(await systemProxyEnvironment({ platform: "win32", env: {}, read: read(SCUTIL) })).toEqual({});
    expect(await systemProxyEnvironment({ platform: "linux", env: {}, read: read(SCUTIL) })).toEqual({});
    expect(await systemProxyEnvironment({ platform: "darwin", env: {}, read: read("<dictionary> {\n  HTTPSEnable : 0\n}\n") })).toEqual({});
    expect(await systemProxyEnvironment({ platform: "darwin", env: {}, read: read("") })).toEqual({});
  });

  it("leaves everything alone when the environment's NO_PROXY already skips every host", async () => {
    expect(await systemProxyEnvironment({ platform: "darwin", env: { NO_PROXY: "*" }, read: read(SCUTIL) })).toEqual({});
    expect(await systemProxyEnvironment({ platform: "darwin", env: { no_proxy: "intranet.example, *" }, read: read(SCUTIL) })).toEqual({});
  });

  it("turns an IPv4 CIDR exception into the range Node's proxy matcher understands, and nothing else", () => {
    expect(cidrAsRange("169.254/16")).toBe("169.254.0.0-169.254.255.255");
    expect(cidrAsRange("10.0.0.0/8")).toBe("10.0.0.0-10.255.255.255");
    expect(cidrAsRange("192.168.1.7/32")).toBe("192.168.1.7-192.168.1.7");
    expect(cidrAsRange("172.16.5.9/12")).toBe("172.16.0.0-172.31.255.255");
    for (const entry of ["*.local", "example.com", "127.0.0.1", "300.1/16", "10.0.0.0/33", "::1/128"]) expect(cidrAsRange(entry)).toBe(entry);
  });
});

const [major, minor] = process.versions.node.split(".").map(Number);
/** Node reads NODE_USE_ENV_PROXY for https.request from 24.5 on. */
const envProxyWorks = major > 24 || (major === 24 && minor >= 5);

/** Starts a real child Node with the env this module gives it and asks whether an HTTPS request to host goes to the proxy. */
async function requestGoesThroughProxy(host) {
  let connections = 0;
  const proxy = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  try {
    const scutil = `<dictionary> {\n  ExceptionsList : <array> {\n    0 : 169.254/16\n  }\n  HTTPSEnable : 1\n  HTTPSPort : ${proxy.address().port}\n  HTTPSProxy : 127.0.0.1\n}\n`;
    const added = await systemProxyEnvironment({ platform: "darwin", env: {}, read: read(scutil) });
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(https?|no|all)_proxy$/i.test(name)));
    const child = `setTimeout(() => process.exit(0), 3000);
      const req = require("node:https").request({ host: process.argv[1], port: 443, timeout: 400 });
      req.on("timeout", () => req.destroy()); req.on("error", () => {}); req.on("close", () => process.exit(0)); req.end();`;
    await new Promise((resolve) => execFile(process.execPath, ["-e", child, host], { env: { ...env, ...added } }, () => resolve()));
    return connections > 0;
  } finally {
    proxy.close();
  }
}

describe.runIf(envProxyWorks)("a server started with that env", () => {
  it("sends HTTPS through the proxy, but not to an address the CIDR exception covers", async () => {
    expect(await requestGoesThroughProxy("203.0.113.5")).toBe(true);
    expect(await requestGoesThroughProxy("169.254.1.2")).toBe(false);
  }, 15_000);
});

describe("main.mjs's use of the system proxy", () => {
  it("never awaits between the shutdown check and the fork, so a recovery restart and a switch cannot both fork", () => {
    const source = readFileSync(new URL("./main.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = source.indexOf("async function startServerOn(");
    const launch = source.slice(start, source.indexOf("utilityProcess.fork(", start));
    expect(start).toBeGreaterThan(-1);
    expect(launch).toContain("if (desktopShutdownStarted)");
    expect(launch).not.toMatch(/\bawait\b/);
    expect(launch).toContain("...systemProxy.latest()");
  });

  it("keeps the last lookup until the next refresh, and starts empty", async () => {
    const results = [{ HTTPS_PROXY: "http://a:1" }, {}];
    const cache = createSystemProxyCache(async () => results.shift());
    expect(cache.latest()).toEqual({});
    await cache.refresh();
    expect(cache.latest()).toEqual({ HTTPS_PROXY: "http://a:1" });
    await cache.refresh();
    expect(cache.latest()).toEqual({});
  });

  it("keeps the newest refresh when an older lookup finishes after it", async () => {
    const pending = [];
    const cache = createSystemProxyCache(() => new Promise((resolve) => pending.push(resolve)));
    const older = cache.refresh();
    const newer = cache.refresh();
    pending[1]({ HTTPS_PROXY: "http://new:2" });
    await newer;
    pending[0]({});
    await older;
    expect(cache.latest()).toEqual({ HTTPS_PROXY: "http://new:2" });
  });
});

describe("the fetch sign-in uses", () => {
  it("waits for the app to be ready, then sends the request as given, without cookies or cache", async () => {
    let ready;
    const sent = [];
    const answer = new Response("ok");
    const signIn = createSystemNetworkFetch({
      app: { whenReady: () => new Promise((resolve) => { ready = resolve; }) },
      net: { fetch: async (...args) => { sent.push(args); return answer; } },
    });
    const { signal } = new AbortController();

    const pending = signIn("https://cloud.example.test/token", { method: "POST", redirect: "error", signal, credentials: "include" });
    await Promise.resolve();
    expect(sent).toEqual([]);
    ready();

    expect(await pending).toBe(answer);
    expect(sent).toEqual([["https://cloud.example.test/token", { method: "POST", redirect: "error", signal, cache: "no-store", credentials: "omit" }]]);
  });

  describe("when the system network fails", () => {
    afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
    const CODE_URL = "https://cloud.example.test/code";
    const failing = (error, direct = async () => new Response("ok")) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const node = vi.fn(direct);
      const system = vi.fn(async () => { throw error; });
      vi.stubGlobal("fetch", node);
      return { warn, node, system, signIn: createSystemNetworkFetch({ app: { whenReady: async () => {} }, net: { fetch: system } }) };
    };
    const request = () => ({ method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000), headers: { authorization: "Bearer token-secret" }, body: '{"email":"person@example.test"}' });

    it.each(["ERR_TUNNEL_CONNECTION_FAILED", "ERR_PROXY_CONNECTION_FAILED", "ERR_PROXY_AUTH_UNSUPPORTED", "ERR_SOCKS_CONNECTION_FAILED"])(
      "%s: sends the same request once more, directly", async (name) => {
        const { warn, node, system, signIn } = failing(new Error(`net::${name}`));
        const init = request();
        expect(await (await signIn(CODE_URL, init)).text()).toBe("ok");
        await signIn(CODE_URL, init);
        expect(system).toHaveBeenCalledTimes(2);
        expect(node.mock.calls).toEqual([[CODE_URL, init], [CODE_URL, init]]);
        expect(node.mock.calls[0][1].signal).toBe(init.signal);
        expect(warn.mock.calls).toEqual([[`[network] the system proxy refused a request (${name}); without the proxy: answered`]]);
      });

    it.each([
      ...["ERR_CERT_AUTHORITY_INVALID", "ERR_CERT_COMMON_NAME_INVALID", "ERR_CERT_DATE_INVALID", "ERR_SSL_PROTOCOL_ERROR", "ERR_SSL_VERSION_OR_CIPHER_MISMATCH", "ERR_PROXY_CERTIFICATE_INVALID",
        "ERR_FAILED", "ERR_TIMED_OUT", "ERR_CONNECTION_TIMED_OUT", "ERR_ABORTED", "ERR_EMPTY_RESPONSE", "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_NAME_NOT_RESOLVED"].map((name) => new Error(`net::${name}`)),
      new Error("Redirect was cancelled"), new DOMException("late", "TimeoutError"), new DOMException("stopped", "AbortError"),
    ])("%s: fails as it is, with no direct attempt", async (error) => {
      const { warn, node, signIn } = failing(error);
      await expect(signIn(CODE_URL, request())).rejects.toBe(error);
      expect(node).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it("takes a 407 whose body fails for the proxy's, and one that reads for the service's own", async () => {
      const { node, system, signIn } = failing(new Error("unused"));
      system.mockImplementationOnce(async () => new Response(new ReadableStream({ start: (body) => body.error(new Error("net::ERR_TUNNEL_CONNECTION_FAILED")) }), { status: 407 }));
      expect((await signIn(CODE_URL, request())).status).toBe(200);
      expect(node).toHaveBeenCalledTimes(1);
      system.mockImplementationOnce(async () => new Response("from the service", { status: 407 }));
      const own = await signIn(CODE_URL, request());
      expect([own.status, await own.text()]).toEqual([407, "from the service"]);
      expect(node).toHaveBeenCalledTimes(1);
    });

    it("fails with the direct attempt's error when that fails too, and logs neither address, email nor token", async () => {
      const cause = Object.assign(new Error("getaddrinfo ENOTFOUND cloud.example.test"), { code: "ENOTFOUND" });
      const blocked = Object.assign(new TypeError("fetch failed"), { cause });
      const { warn, node, signIn } = failing(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"), async () => { throw blocked; });
      await expect(signIn(CODE_URL, request())).rejects.toBe(blocked);
      expect(node).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls).toEqual([["[network] the system proxy refused a request (ERR_TUNNEL_CONNECTION_FAILED); without the proxy: ENOTFOUND"]]);
    });

    it("after the service answered through the proxy, a refused read goes directly but a refused code request does not", async () => {
      const { node, system, signIn } = failing(new Error("net::ERR_TUNNEL_CONNECTION_FAILED"));
      system.mockImplementationOnce(async () => new Response("ok"));
      await signIn(CODE_URL);
      await expect(signIn(CODE_URL, request())).rejects.toThrow("net::ERR_TUNNEL_CONNECTION_FAILED");
      expect(node).not.toHaveBeenCalled();
      system.mockImplementationOnce(async () => new Response("ok"));
      await signIn(CODE_URL);
      await signIn(CODE_URL);
      await signIn(CODE_URL, request());
      expect(node).toHaveBeenCalledTimes(2);
    });
  });

  it("is given to the Cloud sign-in, the account sign-in and its relay tokens", () => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    expect(main).toContain("signInFetch = createSystemNetworkFetch({ app, net })");
    expect(main).toContain("cloudAccountClient({ fetch: signInFetch, ...options,");
    expect(main).toContain("createControlPlaneClient({ baseURL, fetchImpl: signInFetch })");
    expect(main).toMatch(/createDesktopCompanionE2E\(\{[^}]*fetchImpl: signInFetch,/);
  });
});
