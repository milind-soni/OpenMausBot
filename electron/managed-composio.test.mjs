import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createManagedComposioRegistration,
  DEFAULT_MANAGED_COMPOSIO_BROKER_URL,
  ensureManagedComposioCredentials,
  managedComposioAccess,
  managedComposioBrokerUrl,
  managedComposioChildEnvironment,
  normalizeManagedComposioBrokerUrl,
  ownComposioKey,
  sameManagedComposioBroker,
} from "./managed-composio.mjs";

const TOKEN = "a".repeat(64);

describe("managed Composio desktop registration", () => {
  it("publishes only a complete broker credential", () => {
    expect(managedComposioAccess("https://broker.example/", { composioBrokerToken: TOKEN })).toEqual({
      url: "https://broker.example",
      token: TOKEN,
    });
    expect(managedComposioAccess("https://broker.example", {})).toBeNull();
    expect(managedComposioAccess("", { composioBrokerToken: TOKEN })).toBeNull();
  });

  it("uses the default service only in a shipped build (the packaged app, a Cloud home's image); an explicit URL wins", () => {
    expect(DEFAULT_MANAGED_COMPOSIO_BROKER_URL).toMatch(/^https:\/\//);
    expect(managedComposioBrokerUrl(undefined, true)).toBe(DEFAULT_MANAGED_COMPOSIO_BROKER_URL);
    expect(managedComposioBrokerUrl("  ", true)).toBe(DEFAULT_MANAGED_COMPOSIO_BROKER_URL);
    expect(managedComposioBrokerUrl(undefined, false)).toBe("");
    expect(managedComposioBrokerUrl(" http://127.0.0.1:8787/ ", false)).toBe("http://127.0.0.1:8787");
    expect(managedComposioBrokerUrl("http://broker.example", true)).toBe("");
  });

  it("keeps the service on mcp.mausbot.com: every Grok Bot link people paste is made from this address", () => {
    expect(DEFAULT_MANAGED_COMPOSIO_BROKER_URL).toBe("https://mcp.mausbot.com");
  });

  it("takes a token from the service's earlier workers.dev address as the same service's, and no other", () => {
    const earlier = "https://openmausbot-composio.milindsoni201.workers.dev";
    expect(sameManagedComposioBroker(earlier, DEFAULT_MANAGED_COMPOSIO_BROKER_URL)).toBe(true);
    expect(sameManagedComposioBroker(`${DEFAULT_MANAGED_COMPOSIO_BROKER_URL}/`, earlier)).toBe(true);
    expect(sameManagedComposioBroker("https://broker.example/", "https://broker.example")).toBe(true);
    expect(sameManagedComposioBroker("https://other.example", DEFAULT_MANAGED_COMPOSIO_BROKER_URL)).toBe(false);
    expect(sameManagedComposioBroker(earlier, "https://broker.example")).toBe(false);
    expect(sameManagedComposioBroker("", DEFAULT_MANAGED_COMPOSIO_BROKER_URL)).toBe(false);
  });

  it("accepts HTTPS and loopback development brokers but rejects insecure remote URLs", async () => {
    expect(normalizeManagedComposioBrokerUrl("https://broker.example/root/")).toBe(
      "https://broker.example/root",
    );
    expect(normalizeManagedComposioBrokerUrl("http://127.0.0.1:8787/")).toBe(
      "http://127.0.0.1:8787",
    );
    expect(normalizeManagedComposioBrokerUrl("http://localhost:8787")).toBe(
      "http://localhost:8787",
    );
    expect(normalizeManagedComposioBrokerUrl("http://[::1]:8787/")).toBe(
      "http://[::1]:8787",
    );
    expect(normalizeManagedComposioBrokerUrl("http://broker.example")).toBe("");
    expect(normalizeManagedComposioBrokerUrl("https://user:secret@broker.example")).toBe("");
    expect(normalizeManagedComposioBrokerUrl("https://broker.example?redirect=evil")).toBe("");

    const fetchImpl = vi.fn();
    const credentials = { composioBrokerToken: TOKEN };
    await ensureManagedComposioCredentials({
      brokerUrl: "http://broker.example",
      credentials,
      fetchImpl,
      saveCredentials: vi.fn(),
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(managedComposioAccess("http://broker.example", credentials)).toBeNull();
    expect(
      managedComposioChildEnvironment("http://broker.example", credentials, {
        PATH: "/usr/bin",
        OMB_COMPOSIO_BROKER_URL: "http://attacker.example",
        OMB_COMPOSIO_BROKER_TOKEN: "attacker-controlled",
      }),
    ).toEqual({ PATH: "/usr/bin" });
    expect(
      managedComposioChildEnvironment("http://[::1]:8787", credentials, { PATH: "/usr/bin" }),
    ).toEqual({
      PATH: "/usr/bin",
      OMB_COMPOSIO_BROKER_URL: "http://[::1]:8787",
      OMB_COMPOSIO_BROKER_TOKEN: TOKEN,
    });
    expect(
      managedComposioChildEnvironment("https://broker.example", {}, { PATH: "/usr/bin", OMB_COMPOSIO_BROKER_TOKEN: "attacker-controlled" }),
      "the URL alone, for the Grok Bot link, which needs no installation",
    ).toEqual({ PATH: "/usr/bin", OMB_COMPOSIO_BROKER_URL: "https://broker.example" });
  });

  it("registers a new installation and persists it", async () => {
    const credentials = {};
    const saveCredentials = vi.fn(async () => {});
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      json: async () => ({ token: TOKEN, installationId: "installation-test" }),
    }));

    await ensureManagedComposioCredentials({
      brokerUrl: "https://broker.example",
      credentials,
      fetchImpl,
      saveCredentials,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      "https://broker.example/v1/installations",
      expect.objectContaining({ method: "POST", redirect: "error" }),
    );
    expect(credentials).toEqual({
      composioBrokerToken: TOKEN,
      composioInstallationId: "installation-test",
    });
    expect(saveCredentials).toHaveBeenCalledWith(credentials);
  });

  it("settles a stalled optional registration without storing partial credentials", async () => {
    vi.useFakeTimers();
    try {
      const credentials = {};
      const saveCredentials = vi.fn(async () => {});
      const log = vi.fn();
      const fetchImpl = vi.fn(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
          }),
      );
      const operation = ensureManagedComposioCredentials({
        brokerUrl: "https://broker.example",
        credentials,
        fetchImpl,
        saveCredentials,
        log,
        registrationTimeoutMs: 25,
      });

      await vi.advanceTimersByTimeAsync(25);
      await expect(operation).resolves.toBe(credentials);
      expect(credentials).toEqual({});
      expect(saveCredentials).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith(expect.stringContaining("registration failed"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a valid installation identity during a transient broker outage", async () => {
    const credentials = {
      composioBrokerToken: TOKEN,
      composioInstallationId: "installation-test",
    };
    const saveCredentials = vi.fn(async () => {});

    await ensureManagedComposioCredentials({
      brokerUrl: "https://broker.example",
      credentials,
      fetchImpl: vi.fn(async () => {
        throw new Error("offline");
      }),
      saveCredentials,
    });

    expect(credentials).toEqual({
      composioBrokerToken: TOKEN,
      composioInstallationId: "installation-test",
    });
    expect(saveCredentials).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.unstubAllEnvs());

describe("keeping the desktop app off the managed service", () => {
  const launch = async (credentials) => {
    const fetchImpl = vi.fn(async () => new Response("{}", { status: 200 }));
    await createManagedComposioRegistration({
      brokerUrl: () => "https://broker.example",
      readCredentials: () => credentials,
      updateCredentials: async (derive) => derive(credentials),
      changed: () => {},
      fetchImpl,
    }).start();
    return fetchImpl;
  };

  it("with no key and no switch, checks in as before", async () => {
    vi.stubEnv("COMPOSIO_API_KEY", "");
    const fetchImpl = await launch({ composioBrokerToken: TOKEN });
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0][0])).toBe("https://broker.example/v1/me");
  });

  it("sends nothing while the person's own project key is saved or set in the environment", async () => {
    expect(await launch({ composioApiKey: "ak_owner", composioBrokerToken: TOKEN })).not.toHaveBeenCalled();
    expect(await launch({ composioApiKey: "ak_owner" })).not.toHaveBeenCalled();
    vi.stubEnv("COMPOSIO_API_KEY", "ak_from_env");
    expect(await launch({ composioBrokerToken: TOKEN })).not.toHaveBeenCalled();
  });

  it("treats a blank key as no key", () => {
    vi.stubEnv("COMPOSIO_API_KEY", " ");
    expect(ownComposioKey({ composioApiKey: "  " })).toBe(false);
    expect(ownComposioKey({ composioApiKey: "ak_owner" })).toBe(true);
  });

  it("OMB_COMPOSIO_BROKER=off stops registration, check-in and the token handed to the server, with or without a key", async () => {
    vi.stubEnv("OMB_COMPOSIO_BROKER", " Off ");
    vi.stubEnv("COMPOSIO_API_KEY", "");
    expect(managedComposioBrokerUrl(undefined, true)).toBe("");
    expect(managedComposioBrokerUrl("https://broker.example", true)).toBe("");
    expect(managedComposioAccess("https://broker.example", { composioBrokerToken: TOKEN })).toBeNull();
    expect(managedComposioChildEnvironment("https://broker.example", { composioBrokerToken: TOKEN }, {
      PATH: "/usr/bin", OMB_COMPOSIO_BROKER: "off", OMB_COMPOSIO_BROKER_URL: "https://broker.example", OMB_COMPOSIO_BROKER_TOKEN: TOKEN,
    })).toEqual({ PATH: "/usr/bin", OMB_COMPOSIO_BROKER: "off" });

    expect(await launch({ composioBrokerToken: TOKEN })).not.toHaveBeenCalled();
    expect(await launch({})).not.toHaveBeenCalled();
    expect(await launch({ composioApiKey: "ak_owner" })).not.toHaveBeenCalled();
  });

  it("any other value of the switch leaves the service on", () => {
    vi.stubEnv("OMB_COMPOSIO_BROKER", "on");
    expect(managedComposioBrokerUrl(undefined, true)).toBe(DEFAULT_MANAGED_COMPOSIO_BROKER_URL);
  });
});

describe("registering the desktop app until it works", () => {
  const registered = () => Response.json({ token: TOKEN, installationId: "installation-test" }, { status: 201 });
  const offline = () => Promise.reject(new TypeError("fetch failed"));
  const refusal = (status, headers) => () => Response.json({ error: "no" }, { status, headers });

  /** The app from launch, against `service`, which a test swaps as the network or the service changes. */
  const launch = (service, credentials = {}) => {
    vi.stubEnv("COMPOSIO_API_KEY", "");
    const app = { service, credentials, requests: [], told: [], log: [], save: null };
    const registration = createManagedComposioRegistration({
      brokerUrl: () => "https://broker.example",
      readCredentials: () => app.credentials,
      updateCredentials: async (derive) => {
        if (app.save) throw app.save;
        app.credentials = derive({ ...app.credentials });
      },
      changed: () => app.told.push({ token: app.credentials.composioBrokerToken ?? null, trying: registration.trying() }),
      fetchImpl: async (url, init) => {
        app.requests.push({ at: Date.now() - app.began, method: init.method ?? "GET", path: new URL(url).pathname });
        return app.service(init);
      },
      log: (line) => app.log.push(line),
    });
    app.began = Date.now();
    void registration.start();
    return Object.assign(app, { registration, attempts: () => app.requests.map(({ at }) => Math.floor(at / 1000)) });
  };
  const seconds = (count) => vi.advanceTimersByTimeAsync(count * 1000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("asks once when the first registration works, and never again", async () => {
    const app = launch(registered);
    await seconds(3600);
    expect(app.requests).toEqual([{ at: 0, method: "POST", path: "/v1/installations" }]);
    expect(app.credentials).toEqual({ composioBrokerToken: TOKEN, composioInstallationId: "installation-test" });
    expect(app.told).toEqual([{ token: null, trying: true }, { token: TOKEN, trying: false }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("registers by itself once the network is back, asking less and less often until then", async () => {
    const app = launch(offline);
    await seconds(1100);
    expect(app.attempts()).toEqual([0, 15, 45, 105, 225, 465, 765, 1065]);
    expect(app.told.at(-1)).toEqual({ token: null, trying: true });
    app.service = registered;
    await seconds(300);
    expect(app.told.at(-1)).toEqual({ token: TOKEN, trying: false });
    const asked = app.requests.length;
    await seconds(3600);
    expect(app.requests).toHaveLength(asked);
  });

  it.each([408, 429, 500, 503])("tries HTTP %i again", async (status) => {
    const app = launch(refusal(status));
    await seconds(20);
    app.service = registered;
    await seconds(30);
    expect(app.credentials.composioBrokerToken).toBe(TOKEN);
  });

  it("tries again after an answer that is not the service's, such as a Wi-Fi sign-in page", async () => {
    const app = launch(() => new Response("<html>Sign in to the Wi-Fi</html>"));
    await seconds(1);
    app.service = registered;
    await seconds(15);
    expect(app.credentials.composioBrokerToken).toBe(TOKEN);
  });

  it.each([400, 401, 403, 404])("stops at HTTP %i: the service's own no is not asked about again", async (status) => {
    const app = launch(refusal(status));
    await seconds(1);
    app.registration.retryNow();
    await seconds(3600);
    expect(app.attempts()).toEqual([0]);
    expect(app.told.at(-1)).toEqual({ token: null, trying: false });
  });

  it("goes sooner when someone is waiting, at most every 15 seconds and one at a time", async () => {
    const app = launch(offline);
    await seconds(500);
    expect(app.attempts().at(-1)).toBe(465);
    app.requests.length = 0;
    for (let i = 0; i < 40; i++) { app.registration.retryNow(); await seconds(1); }
    expect(app.attempts()).toEqual([500, 515, 530]);
  });

  it("remembers someone waiting while a request hangs", async () => {
    const app = launch(offline);
    await seconds(470);
    app.requests.length = 0;
    let fail;
    app.service = () => new Promise((_resolve, reject) => { fail = reject; });
    app.registration.retryNow();
    await seconds(10);
    app.registration.retryNow();
    app.registration.retryNow();
    expect(app.requests).toHaveLength(1);
    fail(new TypeError("fetch failed"));
    app.service = registered;
    await seconds(15);
    expect(app.credentials.composioBrokerToken).toBe(TOKEN);
  });

  it("never asks before the service's Retry-After, even with someone waiting", async () => {
    const app = launch(refusal(429, { "retry-after": "90" }));
    await seconds(80);
    app.registration.retryNow();
    await seconds(9);
    expect(app.attempts()).toEqual([0]);
    app.service = registered;
    await seconds(20);
    expect(app.requests).toHaveLength(2);
    expect(app.credentials.composioBrokerToken).toBe(TOKEN);
  });

  it("lets other credentials be saved while a registration hangs, and keeps them", async () => {
    let answer;
    const app = launch(() => new Promise((resolve) => { answer = resolve; }));
    await seconds(1);
    app.credentials = { ...app.credentials, openaiApiKey: "sk-saved-meanwhile" };
    answer(registered());
    await seconds(1);
    expect(app.credentials).toEqual({ openaiApiKey: "sk-saved-meanwhile", composioBrokerToken: TOKEN, composioInstallationId: "installation-test" });
  });

  it("stops once the person saves their own project key", async () => {
    const app = launch(offline);
    await seconds(1);
    app.credentials = { composioApiKey: "ak_owner" };
    await seconds(3600);
    expect(app.attempts()).toEqual([0]);
    expect(app.told.at(-1).trying).toBe(false);
  });

  it("does not register a second installation when the first cannot be saved", async () => {
    const app = launch(registered);
    app.save = new Error("disk full");
    await seconds(3600);
    expect(app.requests).toHaveLength(1);
    expect(app.told.at(-1)).toEqual({ token: null, trying: false });
  });

  it("replaces a token the service refused, even when the replacement has to be tried again", async () => {
    const app = launch((init) => (init.method === "POST" ? offline() : new Response(null, { status: 401 })), { composioBrokerToken: "b".repeat(64), composioInstallationId: "gone" });
    await seconds(1);
    expect(app.told.at(-1)).toEqual({ token: null, trying: true });
    app.service = registered;
    await seconds(15);
    expect(app.requests.map(({ path }) => path)).toEqual(["/v1/me", "/v1/installations", "/v1/installations"]);
    expect(app.credentials.composioBrokerToken).toBe(TOKEN);
  });

  it("takes the local server's word that someone wants connected apps, and no other message", async () => {
    const app = launch(offline);
    await seconds(500);
    app.service = registered;
    expect(app.registration.receive({ type: "openmausbot:move-asks" })).toBe(false);
    expect(app.registration.receive(null)).toBe(false);
    await seconds(1);
    expect(app.credentials.composioBrokerToken).toBeUndefined();
    expect(app.registration.receive({ type: "openmausbot:connected-apps-wanted" })).toBe(true);
    await seconds(1);
    expect(app.credentials.composioBrokerToken).toBe(TOKEN);
  });

  it("writes no token or installation id to the log", async () => {
    const app = launch(refusal(503));
    await seconds(1);
    app.service = registered;
    await seconds(60);
    expect(app.log.length).toBeGreaterThan(1);
    expect(app.log.join("\n")).not.toMatch(/aaaa|installation-test/);
  });
});
