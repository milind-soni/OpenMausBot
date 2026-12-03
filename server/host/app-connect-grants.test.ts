import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppConnectGrants, type GrantBot } from "./app-connect-grants.ts";

type TestBot = GrantBot & { engine?: "grok" };

let connected: boolean | Error;
let reads: number;
let bots: TestBot[];
let given: Array<[string, unknown]>;
let refusal: string | undefined;

const grants = () => createAppConnectGrants<TestBot>({
  bots: () => bots,
  usesApps: (bot) => bot.engine !== "grok",
  connected: async () => {
    reads += 1;
    if (connected instanceof Error) throw connected;
    return connected;
  },
  give: (botId, patch) => { given.push([botId, patch]); },
  refusal: () => refusal,
});
/** What the Apps page's first Connect of Apollo does on the server once the sign-in page opened. */
const connect = (watch: ReturnType<typeof grants>, bot: string | null = null) => watch.watch("apollo", bot);
/** `ms` of the server's own reads. */
const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  connected = false;
  reads = 0;
  bots = [];
  given = [];
  refusal = undefined;
});
afterEach(() => { vi.useRealTimers(); });

describe("an app connected in Apps for the first time", () => {
  it("goes to each bot with its own app list or tool list once it connects, with no page watching", async () => {
    bots = [
      { id: "scout", connectorScopes: { apps: { slack: "read" } } },
      { id: "ada", connectorTools: { slack: { tools: "*" } } },
      { id: "free" },
    ];
    const watch = grants();
    connect(watch);
    await after(20_000);
    expect(given).toEqual([]);
    connected = true;
    await after(5_000);
    expect(given).toEqual([
      ["scout", { connectorScopes: { apps: { slack: "read", apollo: "write" } } }],
      ["ada", { connectorTools: { slack: { tools: "*" }, apollo: { tools: "*" } } }],
    ]);
    const done = reads;
    await after(60_000);
    expect(reads, "stops reading once given").toBe(done);
  });

  it("leaves a bot whose apps are off alone, except the bot the Apps page was opened from", async () => {
    bots = [{ id: "scout", composio: false }, { id: "ada", composio: false }, { id: "free" }];
    const watch = grants();
    connect(watch, "ada");
    await after();
    connected = true;
    await after(5_000);
    expect(given).toEqual([["ada", { composio: true, connectorScopes: { apps: { apollo: "write" } } }]]);
  });

  it("skips hidden bots, a member's own helper, and bots whose model can't use apps", async () => {
    bots = [
      { id: "ghost", hidden: true, connectorScopes: { apps: {} } },
      { id: "helper", defaultBot: { person: "sam@example.com" }, connectorScopes: { apps: {} } },
      { id: "grok", engine: "grok", connectorScopes: { apps: {} } },
    ];
    const watch = grants();
    connect(watch);
    await after();
    connected = true;
    await after(5_000);
    expect(given).toEqual([]);
  });

  it("is given at once when the Apps page's own read finds it connected, and only once", async () => {
    bots = [{ id: "scout", connectorScopes: { apps: {} } }];
    const watch = grants();
    connect(watch);
    await after();
    watch.seen({ apollo: { connected: true }, slack: { connected: true } });
    expect(given).toEqual([["scout", { connectorScopes: { apps: { apollo: "write" } } }]]);
    connected = true;
    watch.seen({ apollo: { connected: true } });
    await after(10_000);
    expect(given).toHaveLength(1);
  });

  it("still gives it to the other bots when one bot's save fails", async () => {
    bots = [{ id: "broken", connectorScopes: { apps: {} } }, { id: "scout", connectorScopes: { apps: {} } }];
    const watch = createAppConnectGrants<TestBot>({
      bots: () => bots, usesApps: () => true, connected: async () => connected === true, refusal: () => undefined,
      give: (botId, patch) => { if (botId === "broken") throw new Error("disk full"); given.push([botId, patch]); },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    watch.watch("apollo", null);
    connected = true;
    await after(5_000);
    expect(given).toEqual([["scout", { connectorScopes: { apps: { apollo: "write" } } }]]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it("still gives it to the other bots past a bot whose saved record is malformed", async () => {
    bots = [{ id: "bad", connectorScopes: {} as never }, { id: "scout", connectorScopes: { apps: {} } }];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const watch = grants();
    connect(watch);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([["scout", { connectorScopes: { apps: { apollo: "write" } } }]]);
    warn.mockRestore();
  });

  it("gives nothing for an app the organization's rules refuse by the time it connects", async () => {
    bots = [{ id: "scout", connectorScopes: { apps: {} } }];
    const watch = grants();
    connect(watch);
    await after();
    refusal = "Acme does not allow Apollo";
    connected = true;
    await after(5_000);
    expect(given).toEqual([]);
  });
});

describe("a Connect that gives nothing", () => {
  beforeEach(() => { bots = [{ id: "scout", connectorScopes: { apps: {} } }, { id: "off", composio: false }]; });

  it("a sign-in left open past the watch: reading stops, and a later connection gives nothing", async () => {
    const watch = grants();
    connect(watch);
    await after(15 * 60_000 + 5_000);
    const done = reads;
    connected = true;
    await after(60_000);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([]);
    expect(reads).toBe(done);
  });

  it("a later Connect of the app that asks for no grant ends the watch: an email sign-in, a reconnect, a card in chat", async () => {
    const watch = grants();
    connect(watch, "off");
    watch.stop("apollo");
    connected = true;
    await after(10_000);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([]);
    expect(reads).toBe(0);
  });

  it("a later Connect of the same app replaces the earlier one's bot", async () => {
    const watch = grants();
    connect(watch, "off");
    await after();
    connect(watch);
    await after();
    connected = true;
    await after(5_000);
    expect(given).toEqual([["scout", { connectorScopes: { apps: { apollo: "write" } } }]]);
  });
});
