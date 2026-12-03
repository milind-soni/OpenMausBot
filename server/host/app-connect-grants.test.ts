import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppConnectGrants, type GrantBot } from "./app-connect-grants.ts";

type TestBot = GrantBot & { engine?: "grok" };

let connected: boolean | Error;
let reads: number;
let bots: TestBot[];
let given: Array<[string, unknown]>;
let refusal: string | null;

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
/** Lets the first read land, then `ms` of the server's own reads. */
const after = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  connected = false;
  reads = 0;
  bots = [];
  given = [];
  refusal = null;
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
    watch.started("apollo", { bot: null, reconnect: false });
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
    watch.started("apollo", { bot: "ada", reconnect: false });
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
    watch.started("apollo", { bot: null, reconnect: false });
    await after();
    connected = true;
    await after(5_000);
    expect(given).toEqual([]);
  });

  it("is given at once when the Apps page's own read finds it connected, and only once", async () => {
    bots = [{ id: "scout", connectorScopes: { apps: {} } }];
    const watch = grants();
    watch.started("apollo", { bot: null, reconnect: false });
    await after();
    watch.seen({ apollo: { connected: true }, slack: { connected: true } });
    expect(given).toEqual([["scout", { connectorScopes: { apps: { apollo: "write" } } }]]);
    connected = true;
    watch.seen({ apollo: { connected: true } });
    await after(10_000);
    expect(given).toHaveLength(1);
  });

  it("gives nothing for an app the organization's rules refuse by the time it connects", async () => {
    bots = [{ id: "scout", connectorScopes: { apps: {} } }];
    const watch = grants();
    watch.started("apollo", { bot: null, reconnect: false });
    await after();
    refusal = "Acme does not allow Apollo";
    connected = true;
    await after(5_000);
    expect(given).toEqual([]);
  });
});

describe("a Connect that gives nothing", () => {
  beforeEach(() => { bots = [{ id: "scout", connectorScopes: { apps: {} } }, { id: "off", composio: false }]; });

  it("a reconnect: the bots keep what they had", async () => {
    const watch = grants();
    watch.started("apollo", { bot: "off", reconnect: true });
    connected = true;
    await after(10_000);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([]);
    expect(reads).toBe(0);
  });

  it("a second account of an app connected already", async () => {
    connected = true;
    const watch = grants();
    watch.started("apollo", { bot: null, reconnect: false });
    await after(10_000);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([]);
    expect(reads).toBe(1);
  });

  it("one whose app could not be read as it started", async () => {
    connected = new Error("Composio is down");
    const watch = grants();
    watch.started("apollo", { bot: null, reconnect: false });
    await after();
    connected = true;
    await after(10_000);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([]);
  });

  it("a sign-in left open past the watch: reading stops, and a later connection gives nothing", async () => {
    const watch = grants();
    watch.started("apollo", { bot: null, reconnect: false });
    await after(15 * 60_000 + 5_000);
    const done = reads;
    connected = true;
    await after(60_000);
    watch.seen({ apollo: { connected: true } });
    expect(given).toEqual([]);
    expect(reads).toBe(done);
  });

  it("a later Connect of the same app replaces the earlier one's bot", async () => {
    const watch = grants();
    watch.started("apollo", { bot: "off", reconnect: false });
    await after();
    watch.started("apollo", { bot: null, reconnect: false });
    await after();
    connected = true;
    await after(5_000);
    expect(given).toEqual([["scout", { connectorScopes: { apps: { apollo: "write" } } }]]);
  });
});
