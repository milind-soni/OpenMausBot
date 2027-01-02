import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPair, runServe, runStatus, type CliOptions } from "./cli.ts";
import { listenUrlPath } from "./listen-url.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const mocks = vi.hoisted(() => ({
  readCliStartup: vi.fn(),
  createTunnelAccount: vi.fn(), describeTunnelAccount: vi.fn(), tailscaleStatus: vi.fn(),
  ui: { log: vi.fn(), choose: vi.fn(), ask: vi.fn(), secret: vi.fn(), confirm: vi.fn() },
}));
vi.mock("./cli-setup.ts", () => ({ readCliStartup: mocks.readCliStartup }));
vi.mock("./cli-prompts.ts", async (original) => ({
  ...await original<typeof import("./cli-prompts.ts")>(), defaultSetupIo: () => mocks.ui,
}));
vi.mock("./tailscale.ts", () => ({
  tailscaleStatus: mocks.tailscaleStatus,
  tailscaleServe: vi.fn(), clearLeftoverTailscaleServe: vi.fn(), explainTailscaleFailure: vi.fn(),
}));
vi.mock("./tunnel.ts", () => ({
  createTunnelAccount: mocks.createTunnelAccount, describeTunnelAccount: mocks.describeTunnelAccount,
  cleanupTunnelOrigin: vi.fn(), createTunnelOrigin: vi.fn(), describeTunnelState: vi.fn(),
  ensureCloudflared: vi.fn(), fleetCredential: vi.fn(), guardianEntry: vi.fn(), startTunnel: vi.fn(), tunnelAccess: vi.fn(),
}));

const advertisedOrigin = "https://current.example.test";
const explicitOrigin = "https://override.example.test";
const workspaceId = "4e406646-1030-4613-8878-e227ab722ffc";
const code = "ABCD-EFGH-JKLM";
const ttyDescriptors = [process.stdin, process.stdout].map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
let dataDir: string;
let options: CliOptions;
let publicUrl: string | null;
let remoteWorkspaceId: string;
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.resetAllMocks();
  // The shared test setup supplies a throwaway HOME before module imports.
  dataDir = mkdtempSync(join(process.env.HOME!, "cli-pair-"));
  vi.stubEnv("OMB_DATA_DIR", dataDir);
  options = { command: "pair", port: 18451, dataDir, tailscale: false, tunnel: false, client: false, pair: true, json: false };
  publicUrl = advertisedOrigin;
  remoteWorkspaceId = workspaceId;
  for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
  mocks.ui.choose.mockResolvedValue(0);
  mocks.createTunnelAccount.mockReturnValue({ credentials: { read: () => ({}) } });
  mocks.describeTunnelAccount.mockReturnValue({ address: "https://old-tunnel.example.test", email: "fixture@example.test" });
  mocks.tailscaleStatus.mockResolvedValue({ status: { dnsName: "old-tailnet.example.test" } });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    const local = `http://127.0.0.1:${options.port}`;
    if (url === `${local}/api/health`) return Response.json({ app: "openmausbot", pid: 12345 });
    if (url === `${local}/api/auth/pairing`) {
      if (init?.method === "POST") return Response.json({ code, expiresAt: Date.now() + 300_000, url: `${advertisedOrigin}/pair#code=${code}` });
      return Response.json({ pairings: [], publicUrl });
    }
    if (url === `${local}/.well-known/openmausbot/environment`) return Response.json({ environmentId: workspaceId });
    if ([advertisedOrigin, explicitOrigin].some((origin) => url === `${origin}/.well-known/openmausbot/environment`)) {
      return Response.json({ environmentId: remoteWorkspaceId });
    }
    // No real network fallback is allowed, including stale saved addresses.
    throw new Error(`Unexpected fixture request: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const [index, stream] of [process.stdin, process.stdout].entries()) {
    const descriptor = ttyDescriptors[index];
    if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
    else Reflect.deleteProperty(stream, "isTTY");
  }
  await removeTempDir(dataDir);
});

const printed = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line)).join("\n");

describe("openmausbot pair", () => {
  it("never asks anything: one code, the running server's own link, a QR, and the phone command", async () => {
    expect(await runPair(options)).toBe(0);
    expect(mocks.ui.choose).not.toHaveBeenCalled();
    expect(mocks.readCliStartup).not.toHaveBeenCalled();
    expect(mocks.tailscaleStatus).not.toHaveBeenCalled();
    const posted = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(posted![1]!.body))).toEqual({});
    expect(printed()).toMatch(new RegExp(`Pairing code {3}${code} {3}works once, until .+ · everything`));
    expect(printed()).toContain(`Link           ${advertisedOrigin}/pair#code=${code}`);
    expect(printed()).toMatch(/[▀▄█]/);
    expect(printed()).toContain("For a phone (chat and approvals only)   openmausbot pair --phone --port 18451");
    expect(printed()).not.toContain("doesn't reach");
  });

  it("an explicit --public-url wins over the advertised address", async () => {
    expect(await runPair({ ...options, publicUrl: explicitOrigin })).toBe(0);
    expect(printed()).toContain(`Link           ${explicitOrigin}/pair#code=${code}`);
  });

  it("prints the admin origin's own link too, where the server names one", async () => {
    const adminUrl = `http://127.0.0.1:8798/pair#code=${code}`;
    const answered = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => {
      const response = await answered(input, init);
      return init?.method === "POST" ? Response.json({ ...await response.json() as object, adminUrl }) : response;
    });
    expect(await runPair(options)).toBe(0);
    expect(printed()).toContain(`Link           ${advertisedOrigin}/pair#code=${code}\nSDK customers  ${adminUrl} `);
  });

  it("sends --token-file's token to the pairing route alone, and never prints it", async () => {
    const tokenFile = join(dataDir, "admin-token");
    writeFileSync(tokenFile, "omb_sess_fixture\n");
    expect(await runPair({ ...options, tokenFile })).toBe(0);
    const carried = fetchMock.mock.calls.filter(([, init]) => new Headers(init?.headers).get("authorization") !== null).map(([url]) => new URL(String(url)));
    expect(new Set(carried.map((url) => url.href))).toEqual(new Set([`http://127.0.0.1:${options.port}/api/auth/pairing`]));
    expect(printed()).not.toContain("omb_sess_fixture");
    expect(printed(), "without the token the server refuses it").toMatch(/openmausbot pair --phone --token-file \S+admin-token --port 18451/);
  });

  it("--phone mints a chat-only code", async () => {
    expect(await runPair({ ...options, phone: "ios" })).toBe(0);
    const posted = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(posted![1]!.body))).toEqual({ scopes: ["client"] });
    expect(printed()).toContain("· chat and approvals");
    expect(printed()).not.toContain("For a phone");
  });

  it("still prints the code when the address answers as another server, and says what to fix", async () => {
    remoteWorkspaceId = "another-workspace";
    expect(await runPair(options)).toBe(0);
    expect(printed()).toContain(`Link           ${advertisedOrigin}/pair#code=${code}`);
    expect(printed()).toContain(`✗ ${advertisedOrigin} answers as a different server.`);
    expect(printed()).toContain("The code works once the address answers.");
  });

  it("with no way in: the browser on this machine, and the command that lists the ways in", async () => {
    publicUrl = null;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/health")) return Response.json({ app: "openmausbot", pid: 12345 });
      if (url.endsWith("/api/auth/pairing")) return init?.method === "POST" ? Response.json({ code, expiresAt: Date.now() + 600_000, url: null }) : Response.json({ pairings: [], publicUrl: null });
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    expect(await runPair(options)).toBe(0);
    expect(printed()).toContain(`http://127.0.0.1:${options.port}/pair#code=${code}`);
    expect(printed()).toContain("pick a way in first: openmausbot serve --help");
    expect(printed()).not.toMatch(/[▀▄█]/);
  });

  it("when the desktop app owns the server, says to pair from the app instead of showing the raw refusal", async () => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/health")) return Response.json({ app: "openmausbot", pid: 12345 });
      if (url.endsWith("/api/auth/pairing")) {
        return init?.method === "POST"
          ? Response.json({ error: "forbidden: this change must come from the desktop app or a paired device" }, { status: 403 })
          : Response.json({ pairings: [], publicUrl: null });
      }
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    const failure = await runPair(options).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain("The OpenMausBot desktop app runs this server");
    expect(message).toContain("Settings → Devices");
    // A terminal `serve` would not get the keys the app keeps in its own credential store, so it is not offered.
    expect(message).not.toContain("openmausbot serve");
    expect(message).not.toContain("server refused to mint a pairing code");
  });

  it("says how to start a server when none runs", async () => {
    fetchMock.mockImplementation(async () => { throw new Error("offline"); });
    expect(await runPair(options)).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^No MausBot server answers on port 18451 or from the data folder .*add its --port or --data-dir\. To start one: openmausbot serve --port 18451 --data-dir /));
  });

  it("on a port where nothing answers, finds the server that runs in the data folder", async () => {
    writeFileSync(listenUrlPath(dataDir), JSON.stringify({ url: `http://127.0.0.1:${options.port}`, pid: process.pid }));
    const wrong = { ...options, port: 9000, portChosen: true }, error = vi.fn();
    expect(await runPair(wrong)).toBe(0);
    expect(printed()).toContain(`${advertisedOrigin}/pair#code=${code}`);
    expect(console.error).toHaveBeenLastCalledWith("No MausBot server answers on port 9000. The one in this data folder runs on port 18451, so the code is for that one. For another server, add its --port.");
    expect(await runStatus(wrong, { log: vi.fn(), error, ask: vi.fn() })).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("The one in this data folder runs on port 18451: openmausbot account status --port 18451 --data-dir "));
    expect(await runServe(wrong)).toBe(1);
    expect(console.error).toHaveBeenLastCalledWith("something already answers on http://127.0.0.1:18451; use openmausbot pair --port 18451 against it, or give a second server its own --port and --data-dir");
  });

  describe("on a port that is a proxy", () => {
    const proxied = 8084;
    let behind: string;
    const refusal = "forbidden: this request came through a proxy (pair this device to use the server remotely)";
    const posted = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST").map(([url]) => String(url));

    beforeEach(() => {
      behind = workspaceId;
      const direct = fetchMock.getMockImplementation()!;
      fetchMock.mockImplementation(async (input, init) => {
        const url = new URL(String(input));
        if (url.port !== String(proxied)) return direct(input, init);
        if (url.pathname === "/api/health") return Response.json({ app: "openmausbot", pid: 12345 });
        if (url.pathname === "/.well-known/openmausbot/environment") return Response.json({ environmentId: behind });
        if (new Headers(init?.headers).has("authorization")) return Response.json(init?.method === "POST" ? { code, expiresAt: Date.now() + 300_000, url: null } : { pairings: [], publicUrl: null });
        return Response.json({ error: refusal }, { status: 403 });
      });
      writeFileSync(listenUrlPath(dataDir), JSON.stringify({ url: `http://127.0.0.1:${options.port}`, pid: process.pid }));
      writeFileSync(join(dataDir, "environment-id"), `${workspaceId}\n`);
    });

    it("makes the code at this folder's server behind it, and says on which port", async () => {
      expect(await runPair({ ...options, port: proxied, portChosen: true })).toBe(0);
      expect(printed()).toContain(`Pairing code   ${code} `);
      expect(posted()).toEqual([`http://127.0.0.1:${options.port}/api/auth/pairing`]);
      expect(vi.mocked(console.error).mock.calls).toEqual([["Port 8084 is a proxy in front of a MausBot server, which makes codes only on its own port. The one in this data folder runs on port 18451, so the code is for that one. For another server, add its --port."]]);
    });

    it("makes no code when it leads to another server than this folder's", async () => {
      behind = "0b6d2c0e-5b0c-4d0a-9c35-6f5a2f0b7a11";
      expect(await runPair({ ...options, port: proxied, portChosen: true })).toBe(1);
      expect(posted()).toEqual([]);
      expect(console.error).toHaveBeenLastCalledWith("Port 8084 is a proxy in front of a MausBot server, which makes codes only on its own port. This data folder's server is a different one, on port 18451. Use the --port of the one behind the proxy, or add its --data-dir.");
    });

    it.each([
      ["has ended", () => writeFileSync(listenUrlPath(dataDir), JSON.stringify({ url: `http://127.0.0.1:${options.port}`, pid: 2 ** 30 }))],
      ["has ended and another server took its port", () => writeFileSync(join(dataDir, "environment-id"), "0b6d2c0e-5b0c-4d0a-9c35-6f5a2f0b7a11\n")],
    ])("says what to add when the folder's server %s", async (_, ended) => {
      ended();
      expect(await runPair({ ...options, port: proxied, portChosen: true })).toBe(1);
      expect(posted()).toEqual([]);
      expect(console.error).toHaveBeenLastCalledWith(`Port 8084 is a proxy in front of a MausBot server, which makes codes only on its own port. No server answers from the data folder ${dataDir}. Use the server's own --port, or add its --data-dir.`);
    });

    it("keeps an admin's token on the named port, where the server takes it", async () => {
      const tokenFile = join(dataDir, "admin-token");
      writeFileSync(tokenFile, "omb_sess_fixture\n");
      expect(await runPair({ ...options, port: proxied, portChosen: true, tokenFile })).toBe(0);
      expect(new Set(fetchMock.mock.calls.map(([url]) => new URL(String(url)).port))).toEqual(new Set([String(proxied)]));
      expect(console.error).not.toHaveBeenCalled();
    });
  });
});

describe("the phone-app link `openmausbot pair --phone android` scans", () => {
  const credential = `omb_pair_${"b".repeat(43)}`;
  const serverName = "Miguel's computer";
  const pairingResponse = (fields: Record<string, unknown>) => {
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url === `http://127.0.0.1:${options.port}/api/health`) return Response.json({ app: "openmausbot", pid: 12345 });
      if (url === `http://127.0.0.1:${options.port}/api/auth/pairing`) {
        return init?.method === "POST" ? Response.json({ code, expiresAt: Date.now() + 300_000, credential, serverName, ...fields }) : Response.json({ pairings: [], publicUrl: null });
      }
      throw new Error(`Unexpected fixture request: ${url}`);
    });
  };

  it("builds the invite for --public-url from the server's credential and name, and never prints it as text", async () => {
    pairingResponse({ url: null, inviteUrl: null });
    expect(await runPair({ ...options, phone: "android", publicUrl: explicitOrigin })).toBe(0);
    expect(printed()).not.toContain("openmausbot://");
    expect(printed()).not.toContain(credential);
    expect(printed()).toContain("scan this with the MausBot app");
  });

  it("keeps a proxy path in the web link", async () => {
    pairingResponse({ url: `https://proxy.example.test/omb/pair#code=${code}`, inviteUrl: null });
    expect(await runPair({ ...options, label: "Pixel" })).toBe(0);
    expect(printed()).toContain(`https://proxy.example.test/omb/pair#code=${code}`);
  });

  it("gives the code the admin's --label, which names the person once their phone redeems it", async () => {
    pairingResponse({ url: null, inviteUrl: null });
    expect(await runPair({ ...options, phone: "ios", label: "Jessica" })).toBe(0);
    const posted = fetchMock.mock.calls.find(([url, init]) => String(url).endsWith("/api/auth/pairing") && init?.method === "POST");
    expect(JSON.parse(String(posted![1]!.body))).toEqual({ label: "Jessica", scopes: ["client"] });
  });
});

describe("pair --ttl", () => {
  it("asks the server to keep the code open that long and says until when", async () => {
    const day = Date.now() + 86_400_000;
    fetchMock.mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/health")) return Response.json({ app: "openmausbot", pid: 12345 });
      if (url.endsWith("/api/auth/pairing")) return init?.method === "POST" ? Response.json({ code, expiresAt: day, url: null }) : Response.json({ pairings: [], publicUrl: null });
      throw new Error(`Unexpected fixture request: ${url}`);
    });
    expect(await runPair({ ...options, pairTtlMs: 86_400_000 })).toBe(0);
    const posted = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
    expect(JSON.parse(String(posted![1]!.body))).toEqual({ ttlMs: 86_400_000 });
    expect(printed()).toMatch(/until tomorrow /);
  });
});
