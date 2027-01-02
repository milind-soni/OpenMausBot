import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConnectorCardData } from "../../shared/connector-card.ts";
import type { WireMessage } from "../../shared/wire.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createConnectorRoutes, type ConnectorRouteDeps } from "./connectors.ts";
import type { RouteContext } from "./table.ts";

const auth = { kind: "session", session: { email: "ada@acme.test" }, scopes: ["admin"] } as unknown as RequestAuth;

function setup(own: { status: number; body: unknown } | null = null, signedOut?: readonly string[]) {
  const record = vi.fn(), known = new Set<string>(), gone = vi.fn(), holds = vi.fn(), signingIn = vi.fn();
  const route = createConnectorRoutes({
    cfg: () => ({}), appRefusal: () => null, routineHoldsConnections: holds, accountsRemoved: gone, record,
    ...(signedOut ? { signedOut: { removed: (_app: string, id: string) => signedOut.includes(id), signingIn } } : {}),
    composio: { connectionsOwner: () => "ada", ownerChanges: () => 0, removeAccount: async () => ({ removed: 1 }), authorizeService: async () => ({ url: "https://sign-in.example" }), removeService: async () => ({ removed: 1 }) },
    settingsApps: { authorize: async () => own, remove: async () => own },
    connectionHealth: { added: (_kind: "app", slug: string) => !known.has(slug) && Boolean(known.add(slug)), removed: (_kind: "app", slug: string) => { known.delete(slug); } },
  } as unknown as ConnectorRouteDeps);
  const call = async (method: string, path: string) => {
    const json = vi.fn();
    await route({ req: {} as IncomingMessage, res: {} as ServerResponse, path, method, auth, json, readBody: async () => ({}), url: new URL(`http://localhost${path}`) } as unknown as RouteContext);
    return json.mock.calls[0]![1] as number;
  };
  return { record, call, gone, holds, signingIn };
}

it("tells which accounts are gone, and nothing of a person's own", async () => {
  const { call, gone } = setup();
  await call("DELETE", "/api/connectors/gmail/accounts/ca_1");
  await call("DELETE", "/api/connectors/gmail");
  expect(gone.mock.calls).toEqual([["gmail", "ca_1"], ["gmail"]]);
  const own = setup({ status: 200, body: {} });
  await own.call("DELETE", "/api/connectors/gmail");
  expect(own.gone).not.toHaveBeenCalled();
});

it("keeps what rests on a signed-out account when it is removed: the person may be signing in again", async () => {
  const { call, gone, holds } = setup(null, ["ca_1"]);
  await call("DELETE", "/api/connectors/gmail/accounts/ca_1");
  expect(gone).not.toHaveBeenCalled();
  expect(holds).not.toHaveBeenCalled();
  await call("DELETE", "/api/connectors/gmail/accounts/ca_2");
  expect(gone.mock.calls).toEqual([["gmail", "ca_2"]]);
  expect(holds.mock.calls).toEqual([["removed"]]);
});

it("tells that a sign-in to an app began, and nothing of a person's own", async () => {
  const { call, signingIn } = setup(null, ["ca_1"]), own = setup({ status: 200, body: {} }, []);
  await call("DELETE", "/api/connectors/gmail/accounts/ca_1");
  expect(signingIn).not.toHaveBeenCalled();
  await call("POST", "/api/connectors/gmail/authorize");
  expect(signingIn.mock.calls).toEqual([["gmail"]]);
  await own.call("POST", "/api/connectors/gmail/authorize");
  expect(own.signingIn).not.toHaveBeenCalled();
});

it("records an app when it is first connected for the team, and again when it is removed", async () => {
  const { record, call } = setup();
  expect(await call("POST", "/api/connectors/gmail/authorize")).toBe(200);
  expect(await call("POST", "/api/connectors/gmail/authorize"), "a second account").toBe(200);
  expect(await call("DELETE", "/api/connectors/gmail")).toBe(200);
  expect(record.mock.calls.map(([who, row]) => [who, row])).toEqual([
    [auth, { category: "config", action: "app.add", target: { kind: "app", id: "gmail" } }],
    [auth, { category: "config", action: "app.remove", target: { kind: "app", id: "gmail" } }],
  ]);
});

it("records nothing when a person connects their own", async () => {
  const { record, call } = setup({ status: 200, body: {} });
  await call("POST", "/api/connectors/gmail/authorize");
  await call("DELETE", "/api/connectors/gmail");
  expect(record).not.toHaveBeenCalled();
});

function cardSetup(connector: Partial<ConnectorCardData> = {}, signedOut?: ConnectorRouteDeps["signedOut"]) {
  let card: ConnectorCardData | null = { slug: "gmail", label: "Gmail", description: "", status: "authorizing", resumeKey: "request-1", ...connector };
  const asked: Array<{ answer(status: string, accounts?: unknown[]): void; refuse(): void }> = [];
  const composioAnswer = () => new Promise<any>((resolve, reject) => {
    asked.push({ answer: (status, accounts) => resolve({ gmail: { connected: status === "ACTIVE", pending: status === "INITIATED", status, accounts } }), refuse: () => reject(new Error("refused")) });
  });
  const change = (patch: Partial<ConnectorCardData>) => { card = { ...card!, ...patch }; };
  const patchMessage = vi.fn((_thread: string, _id: string, patch: Partial<WireMessage>) => { card = patch.connector!; });
  const settled = vi.fn();
  const route = createConnectorRoutes({
    cfg: () => ({}), appRefusal: () => null,
    composio: { connectionStatus: composioAnswer, authorizeService: composioAnswer, normalizeAccountAlias: (alias?: string) => alias, connectionsOwner: () => "ada", ownerChanges: () => 0 },
    mayCarryOn: () => false, signedOut,
    connectorMessage: () => card && { id: "card-1", kind: "connector", connector: card } as WireMessage,
    patchMessage, connectCardSettle: { card: settled },
    maybeResumeConnectors: () => { if (card?.status === "connected" && !card.dismissed && !card.stopped) change({ resumed: true }); return true; },
  } as unknown as ConnectorRouteDeps);
  const call = async (method: string, action: string, body = {}) => {
    const path = `/api/bots/iris/connector-cards/card-1/${action}`;
    const json = vi.fn();
    await route({ req: {}, res: {}, path, method, auth, json, readBody: async () => ({ threadId: "t1", ...body }), url: new URL(`http://localhost${path}?threadId=t1`) } as unknown as RouteContext);
    return json.mock.calls[0]?.[2];
  };
  return { asked, change, patchMessage, settled, call, card: () => card, remove: () => { card = null; } };
}

it("keeps a resumed connect card resumed when an older check answers last", async () => {
  const { asked, call, card } = cardSetup();
  const older = call("GET", "status"), newer = call("GET", "status");
  asked[1]!.answer("ACTIVE");
  await newer;
  asked[0]!.answer("INITIATED");
  await older;
  expect(card()).toMatchObject({ status: "connected", resumed: true });
});

it.each([["stopped", { stopped: true }], ["superseded", { superseded: true }], ["relabelled", { alias: "work" }]] as const)(
  "leaves a connect card %s during a check as it is, and still settles other cards for the app", async (_name, during) => {
    const { asked, call, change, card, patchMessage, settled } = cardSetup();
    const checking = call("GET", "status");
    change(during);
    asked[0]!.answer("ACTIVE");
    await checking;
    expect(patchMessage).not.toHaveBeenCalled();
    expect(card()).toMatchObject({ status: "authorizing", ...during });
    expect(settled).toHaveBeenCalledWith("gmail", undefined);
  });

it.each([
  ["authorizing", { connected: false, pending: true, status: "authorizing" }],
  ["failed", { connected: false, pending: false, status: "failed" }],
  ["connected", { connected: true, pending: false, status: "connected" }],
] as const)("answers a check for the old label with the relabelled connect card, now %s", async (status, answer) => {
  const { asked, call, change } = cardSetup();
  const checking = call("GET", "status");
  change({ alias: "work", status });
  asked[0]!.answer("ACTIVE");
  expect(await checking).toEqual(answer);
});

it.each([["REVOKED", "failed"], ["not_connected", "authorizing"]] as const)(
  "moves a connected connect card off connected when a later check answers %s", async (answer, status) => {
    const { asked, call, card } = cardSetup({ status: "connected", resumed: true });
    const checking = call("GET", "status");
    asked[0]!.answer(answer);
    await checking;
    expect(card()).toMatchObject({ status, resumed: true });
  });

it("writes nothing for a connect card deleted during a check", async () => {
  const { asked, call, remove, patchMessage } = cardSetup();
  const checking = call("GET", "status");
  remove();
  asked[0]!.answer("FAILED");
  await checking;
  expect(patchMessage).not.toHaveBeenCalled();
});

it("keeps a connection made after the turn was stopped", async () => {
  const { asked, call, card } = cardSetup({ stopped: true });
  const checking = call("GET", "status");
  asked[0]!.answer("ACTIVE");
  await checking;
  expect(card()).toMatchObject({ status: "connected", stopped: true });
});

it.each([["stopped", { stopped: true }], ["connected", { status: "connected" }]] as const)(
  "leaves a connect card %s while a sign-in starts as it is when that fails", async (_name, during) => {
    const { asked, call, change, card, patchMessage } = cardSetup({ status: "required" });
    const authorizing = call("POST", "authorize");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    change(during);
    const before = card();
    asked[0]!.refuse();
    await expect(authorizing).rejects.toThrow("refused");
    expect(patchMessage).toHaveBeenCalledOnce();
    expect(card()).toEqual(before);
  });

it("gives a connect card its earlier account label back when the sign-in under a new one fails", async () => {
  const { asked, call, card } = cardSetup({ status: "failed", alias: "work" });
  const authorizing = call("POST", "authorize", { alias: "personal" });
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  expect(card()).toMatchObject({ status: "authorizing", alias: "personal" });
  asked[0]!.refuse();
  await expect(authorizing).rejects.toThrow("refused");
  expect(card()).toMatchObject({ status: "failed", alias: "work", error: "refused" });
});

describe("Reconnect on the card of an app that was signed out", () => {
  const reconnect = (makeRoom: () => Promise<boolean>) => {
    const made = vi.fn(makeRoom), began = vi.fn();
    return { made, began, ...cardSetup({ status: "required", signedOut: true, alias: "Work" }, { makeRoom: made, removed: () => false, signingIn: began }) };
  };

  it("makes room for the new sign-in before it starts it", async () => {
    const { made, began, asked, call, card } = reconnect(async () => true);
    const pressing = call("POST", "authorize");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(made).toHaveBeenCalledWith(expect.objectContaining({ slug: "gmail", alias: "Work" }));
    expect(began).toHaveBeenCalledWith("gmail");
    expect(card()).toMatchObject({ status: "authorizing", signedOut: true });
    asked[0]!.refuse();
    await expect(pressing).rejects.toThrow("refused");
  });

  it("starts none when the account works again, and shows it connected", async () => {
    const { asked, call, card, settled } = reconnect(async () => false);
    const pressing = call("POST", "authorize");
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    asked[0]!.answer("ACTIVE", [{ alias: "Work", status: "ACTIVE" }]);
    expect(await pressing).toEqual({ connected: true });
    expect(asked).toHaveLength(1);
    expect(card()).toMatchObject({ status: "connected" });
    expect(settled).toHaveBeenCalledWith("gmail", "Work");
  });

  it("says on the card why it could not", async () => {
    const { asked, call, card } = reconnect(async () => { throw new Error("The connected apps could not be read."); });
    await expect(call("POST", "authorize")).rejects.toThrow("could not be read");
    expect(asked).toEqual([]);
    expect(card()).toMatchObject({ status: "failed", error: "The connected apps could not be read.", alias: "Work" });
  });
});

describe("a sign-in finished with nobody looking at its card", () => {
  type Account = { alias?: string; status: string };
  const MINUTE = 60_000;

  function pressed(connector: Partial<ConnectorCardData> = {}) {
    const cards = new Map<string, ConnectorCardData>([["card-1", { slug: "gmail", label: "Gmail", description: "", status: "required", resumeKey: "request-1", ...connector }]]);
    const world = { account: { status: "INITIATED" } as Account, owner: "ada", ownerChanges: 0, duringSignIn: (): void | Promise<void> => {}, session: true, scopes: ["admin"], sees: true, level: "chat", hidden: false, refused: null as string | null, ready: true, down: false };
    const carriedOn = vi.fn(), settled = vi.fn(), reads = vi.fn();
    let held: Promise<void> | null = null;
    const route = createConnectorRoutes({
      cfg: () => ({}), appRefusal: () => world.refused, routineHoldsConnections: () => {}, connectionHealth: { added: () => false },
      composio: {
        authorizeService: async () => { await world.duringSignIn(); return { url: "https://sign-in.example" }; },
        normalizeAccountAlias: (alias?: string) => alias, connectionsOwner: () => world.owner, ownerChanges: () => world.ownerChanges,
        connectionStatus: async (_cfg: unknown, slugs: string[]) => {
          reads(slugs);
          await held;
          if (world.down) throw new Error("HTTP 429");
          const { status } = world.account;
          return Object.fromEntries(slugs.map((slug) => [slug, { connected: status === "ACTIVE", pending: status === "INITIATED", status, accounts: [world.account] }]));
        },
      },
      session: () => world.session ? { id: "s1", scopes: world.scopes } : null,
      visibleFor: () => ({ bot: () => world.sees, level: () => world.level, hides: () => world.hidden }),
      mayCarryOn: () => world.ready,
      connectorMessage: (_bot: string, _thread: string, id: string) => cards.has(id) ? { id, kind: "connector", connector: cards.get(id) } as WireMessage : null,
      patchMessage: (_thread: string, id: string, patch: Partial<WireMessage>) => { cards.set(id, patch.connector!); },
      connectCardSettle: { card: settled },
      maybeResumeConnectors: (_thread: string, key: string) => {
        for (const [id, card] of cards) if (card.resumeKey === key && card.status === "connected" && !card.resumed && !card.stopped) { cards.set(id, { ...card, resumed: true }); carriedOn(key); }
        return true;
      },
    } as unknown as ConnectorRouteDeps);
    const call = async (method: string, action: string, id = "card-1", alias?: string) => {
      const path = `/api/bots/iris/connector-cards/${id}/${action}`;
      await route({ req: {}, res: {}, path, method, auth, json: vi.fn(), readBody: async () => ({ threadId: "t1", ...(alias ? { alias } : {}) }), url: new URL(`http://localhost${path}?threadId=t1`) } as unknown as RouteContext);
    };
    return {
      world, cards, carriedOn, settled, reads, call, connect: (id?: string, alias?: string) => call("POST", "authorize", id, alias),
      change: (patch: Partial<ConnectorCardData>) => { cards.set("card-1", { ...cards.get("card-1")!, ...patch }); },
      holdReads: () => { let release!: () => void; held = new Promise((resolve) => { release = resolve; }); return release; },
    };
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("carries on once, settles the same app's other cards as an open card does, and asks no more", async () => {
    const h = pressed();
    await h.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn.mock.calls).toEqual([["request-1"]]);
    expect(h.settled.mock.calls).toEqual([["gmail", undefined]]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(h.reads).toHaveBeenCalledOnce();
  });

  it("adds no check while a screen asks", async () => {
    const h = pressed();
    await h.connect();
    for (let i = 0; i < 45; i++) { await vi.advanceTimersByTimeAsync(4_000); await h.call("GET", "status"); }
    expect(h.reads).toHaveBeenCalledTimes(45);
  });

  it("carries on once when a screen and the server notice together", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    const release = h.holdReads();
    await vi.advanceTimersByTimeAsync(10_000);
    const screen = h.call("GET", "status");
    expect(h.reads).toHaveBeenCalledTimes(2);
    release();
    await screen;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("asks less often after two minutes and stops when the link has run out", async () => {
    const h = pressed();
    await h.connect();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(12);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(31);
    expect(vi.getTimerCount()).toBe(0);
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(31);
    expect(h.carriedOn).not.toHaveBeenCalled();
  });

  it("says the sign-in ran out when the service does", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "EXPIRED" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.cards.get("card-1")).toMatchObject({ status: "failed" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("asks nothing after a machine slept past the link", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.reads).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  const ends: Array<[string, (h: ReturnType<typeof pressed>) => void]> = [
    ["the card was dismissed", (h) => h.change({ dismissed: true })],
    ["a newer card replaced it", (h) => h.change({ superseded: true })],
    ["it is for another account now", (h) => h.change({ alias: "work" })],
    ["the chat or bot is gone", (h) => { h.cards.clear(); }],
    ["the apps are another person's", (h) => { h.world.owner = "grace"; }],
    ["the session ended", (h) => { h.world.session = false; }],
    ["the person is no longer an admin", (h) => { h.world.scopes = ["client"]; }],
    ["the person no longer sees the bot", (h) => { h.world.sees = false; }],
    ["the person may only view the bot", (h) => { h.world.level = "view"; }],
    ["the person no longer sees the chat", (h) => { h.world.hidden = true; }],
    ["the app is no longer allowed", (h) => { h.world.refused = "not allowed"; }],
  ];
  it.each(ends)("neither asks nor carries on once %s", async (_name, end) => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    end(h);
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.reads).not.toHaveBeenCalled();
    expect(h.carriedOn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(ends)("does not carry on when, while it asks, %s", async (_name, end) => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    const release = h.holdReads();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.reads).toHaveBeenCalledOnce();
    end(h);
    release();
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.carriedOn).not.toHaveBeenCalled();
    expect(h.settled).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the connection of a stopped card, as an open card does, and carries nothing on", async () => {
    const h = pressed();
    await h.connect();
    h.change({ stopped: true });
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(h.cards.get("card-1")).toMatchObject({ status: "connected", stopped: true });
    expect(h.reads).toHaveBeenCalledOnce();
    expect(h.carriedOn).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("carries on when starting the sign-in gave the key its first Composio user, not when it moved to another", async () => {
    const first = pressed(), moved = pressed();
    first.world.duringSignIn = () => { first.world.owner = "ada, named"; };
    moved.world.duringSignIn = () => { moved.world.owner = "grace"; moved.world.ownerChanges += 1; };
    for (const h of [first, moved]) { h.world.account = { status: "ACTIVE" }; await h.connect(); }
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(first.carriedOn).toHaveBeenCalledOnce();
    expect(moved.carriedOn).not.toHaveBeenCalled();
  });

  it("follows the later of two presses when the earlier one's sign-in starts last", async () => {
    const h = pressed();
    let start!: () => void;
    h.world.duringSignIn = () => new Promise((resolve) => { start = resolve; });
    const earlier = h.connect("card-1", "home");
    await vi.waitFor(() => expect(start).toBeDefined());
    h.world.duringSignIn = () => {};
    await h.connect("card-1", "work");
    start();
    await earlier;
    h.world.account = { alias: "work", status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.cards.get("card-1")).toMatchObject({ alias: "work", status: "connected" });
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("does not take another account of the same app for the one asked for", async () => {
    const h = pressed({ alias: "work" });
    await h.connect();
    h.world.account = { alias: "home", status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.carriedOn).not.toHaveBeenCalled();
    h.world.account = { alias: "Work", status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("keeps its pace and says nothing while the service refuses, then carries on", async () => {
    const said = [vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "log")];
    const h = pressed();
    await h.connect();
    h.world.down = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.reads).toHaveBeenCalledTimes(6);
    expect(h.cards.get("card-1")).toMatchObject({ status: "authorizing", error: undefined });
    h.world.down = false;
    h.world.account = { status: "ACTIVE" };
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn).toHaveBeenCalledOnce();
    for (const spy of said) expect(spy).not.toHaveBeenCalled();
  });

  it("waits without asking while the server may not start work", async () => {
    const h = pressed();
    await h.connect();
    h.world.account = { status: "ACTIVE" };
    h.world.ready = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(h.reads).not.toHaveBeenCalled();
    h.world.ready = true;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.carriedOn).toHaveBeenCalledOnce();
  });

  it("asks once for every waiting card, one watch each, and follows at most fifty", async () => {
    const h = pressed();
    for (let i = 0; i < 60; i++) {
      h.cards.set(`many-${i}`, { slug: `app-${i}`, label: "App", description: "", status: "required", resumeKey: `many-${i}` });
      await h.connect(`many-${i}`);
      await h.connect(`many-${i}`);
    }
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.reads).toHaveBeenCalledOnce();
    expect(h.reads.mock.calls[0]![0]).toEqual(Array.from({ length: 50 }, (_, i) => `app-${i + 10}`));
  });
});
