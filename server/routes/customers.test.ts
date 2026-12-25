import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { registerTenantSources } from "../license-tenants.ts";
import { createCustomersRoutes } from "./customers.ts";
import type { RouteContext } from "./pass.ts";

beforeEach(() => registerTenantSources({ held: () => new Set(["north"]) }));
afterEach(() => registerTenantSources(null));

type Bot = { state: "on" | "off" | "hold"; paused?: true; blocked?: string; detached?: true; executing?: true };
const on = (): Bot => ({ state: "on" }), off = (): Bot => ({ state: "off", paused: true }), held = (paused?: true): Bot => ({ state: "hold", blocked: "recovery_required", ...(paused && { paused }) });

/** The bots of one tenant, changed as the platform changes them; `broken` can't be. */
function fixture(bots: Record<string, Bot>, broken?: string) {
  const installation = vi.fn((_auth: unknown, name: string, body: unknown) => {
    const { action } = body as { action: string }, bot = bots[name]!;
    if (name === broken) return { status: 409, body: { error: "missing_journal" } };
    if (action === "pause") Object.assign(bot, { paused: true, ...(bot.state === "on" && { state: "off" }) });
    if (action === "resume") bots[name] = on();
    if (action === "recover") bots[name] = bot.paused ? off() : on();
    if (action === "disable") delete bots[name];
    return { status: 200, body: { id: name, tenant: "north", ...(action === "recover" || action === "rotate" ? { key: "omp_" + action, ...(bot.paused && { paused: true }) } : {}) } };
  });
  const overview = () => ({ installations: Object.entries(bots).map(([bot, one]) => ({ bot, tenant: "north", answers: 0, failures: 0, waiting: 0, executing: false, ...one })) });
  const sendTest = vi.fn(() => (): { status: string; reply?: string; failure?: string } => ({ status: "running" }));
  let at = 1_000_000, live = true, botThere = false, sandboxed = true;
  const route = createCustomersRoutes({
    botApi: { installation, overview, sendTest } as never, botName: (bot) => "Bot " + bot, engines: () => ["claude"],
    routes: () => [async ({ res, path, json }) => { if (!path.endsWith("/bot-api")) throw Object.assign(new Error("name must fit on one line"), { status: 400 }); json(res, 200, {}); }],
    ownAddress: () => false, signedIn: () => live, botAtOwnPage: async () => botThere, signInCommand: () => "openmausbot pair", sandboxed: () => sandboxed, now: () => at,
  });
  const ask = async (body: unknown, path = "/api/customers/change", method = "POST") => {
    let answer: { status: number; body: any } | undefined;
    const headers = { host: "127.0.0.1:8787", origin: "http://127.0.0.1:8787", "sec-fetch-site": "same-origin", "content-type": "application/json" };
    await route({
      // SAFETY: the route and its access rule read only these
      req: { method, headers, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage, res: { setHeader() {} } as unknown as ServerResponse,
      url: new URL("http://127.0.0.1" + path), path, method, auth: { kind: "loopback", scopes: ["admin", "client"], desktopViewer: true },
      readBody: async () => { if (body instanceof Error) throw body; return body; }, json: (_res, status, sent) => { answer = { status, body: sent }; },
    } satisfies RouteContext);
    return answer!;
  };
  const change = (action: string, more: object = {}) => ask({ action, customer: "north", ...more });
  return { ask, change, bots, sendTest, signOut: () => { live = false; }, botArrives: () => { botThere = true; }, sandboxGoes: () => { sandboxed = false; }, wait: (ms: number) => { at += ms; },
    did: () => installation.mock.calls.splice(0).map(([, bot, body]) => bot + " " + (body as { action: string }).action) };
}

it("stops every bot it can when one fails, says which one is still on, and tries that one again", async () => {
  const f = fixture({ one: on(), two: on(), three: on() }, "two");
  const stopped = await f.change("pause");
  expect(stopped).toMatchObject({ status: 200, body: { failed: [{ botId: "two", error: "missing_journal" }] } });
  expect(stopped.body.view).toMatchObject({ customers: [{ id: "north", bots: [{ state: "off" }, { state: "on" }, { state: "off" }] }] });
  f.did();
  await f.change("pause");
  expect(f.did()).toEqual(["two pause"]);
});

it("stops a bot on hold too, and its new keys leave it stopped", async () => {
  const f = fixture({ one: on(), two: held(), gone: { ...held(), detached: true } });
  expect(await f.change("pause")).toMatchObject({ status: 200, body: { failed: [], view: { customers: [{ bots: [{ state: "off" }, { state: "hold", paused: true }, { state: "hold" }] }] } } });
  expect(f.did()).toEqual(["one pause", "two pause"]);
  expect(await f.change("pause")).toMatchObject({ status: 409, body: { error: "nothing_to_change" } });
  expect(await f.change("keys", { botId: "two" })).toMatchObject({ status: 200, body: { keys: [{ botId: "two", key: "omp_recover" }] } });
  expect(f.bots.two).toEqual(off());
  expect(await f.change("keys", { botId: "gone" })).toMatchObject({ status: 409, body: { error: "server_only" } });
  await f.change("keys", { botId: "one" });
  expect(f.did()).toEqual(["two recover", "one rotate"]);
});

it("turns every bot on again, each with what its state needs", async () => {
  const f = fixture({ paused: off(), held: held(), both: held(true), other: { state: "hold", blocked: "credential_mismatch" }, on: on() });
  const { body } = await f.change("resume");
  expect(f.did()).toEqual(["paused resume", "held recover", "both recover", "both resume", "other rotate"]);
  expect(body.keys.map((one: { botId: string }) => one.botId)).toEqual(["held", "both", "other"]);
  const only = fixture({ gone: { ...held(), detached: true } });
  expect(await only.change("resume")).toMatchObject({ status: 409, body: { error: "server_only" } });
});

it("removes a customer with a bot on hold, and none that it would leave half removed", async () => {
  const f = fixture({ one: on(), two: held() });
  expect(await f.change("remove", { confirm: "north" })).toMatchObject({ status: 200, body: { failed: [], view: { customers: [] } } });
  expect(f.did()).toEqual(["one disable", "two disable"]);
  for (const [other, error] of [[{ ...held(), detached: true }, "delete_bot_first"], [{ ...on(), executing: true }, "reconcile_before_disable"]] as const) {
    const kept = fixture({ one: on(), other });
    expect(await kept.change("remove", { confirm: "north" })).toMatchObject({ status: 409, body: { error } });
    expect(kept.did()).toEqual([]);
  }
});

it("changes nothing for someone who signed out while it was on its way", async () => {
  const f = fixture({ one: on() });
  f.signOut();
  expect(await f.change("keys", { botId: "one" })).toMatchObject({ status: 401, body: { error: "session_ended" } });
  expect(await f.ask({ customer: "north", botId: "one", message: "Hello" }, "/api/customers/test")).toMatchObject({ status: 401 });
  expect(f.did()).toEqual([]);
  expect(f.sendTest).not.toHaveBeenCalled();
});

it("gives test messages a small limit of their own, for each bot", async () => {
  const f = fixture({ one: on(), two: on() });
  const test = async (botId: string) => (await f.ask({ customer: "north", botId, message: "Hello" }, "/api/customers/test")).status;
  for (let sent = 0; sent < 5; sent++) expect(await test("one")).toBe(202);
  expect(await test("one")).toBe(429);
  expect(await test("two")).toBe(202);
  f.wait(60_000);
  expect(await test("one")).toBe(202);
});

it("says how a test message stands, and that its bot was stopped while the message waited", async () => {
  const f = fixture({ one: on() });
  const stands = async (state: { status: string; reply?: string; failure?: string }) => {
    f.sendTest.mockReturnValueOnce(() => state);
    const { body } = await f.ask({ customer: "north", botId: "one", message: "Hello" }, "/api/customers/test");
    f.wait(60_000);
    return f.ask(undefined, "/api/customers/test/" + body.id, "GET");
  };
  expect(await stands({ status: "running" })).toEqual({ status: 200, body: { status: "running" } });
  expect(await stands({ status: "operator_required" })).toEqual({ status: 200, body: { status: "needs_approval" } });
  expect(await stands({ status: "completed", reply: "Hi" })).toEqual({ status: 200, body: { status: "answered", reply: "Hi" } });
  expect(await stands({ status: "failed", failure: "busy" })).toEqual({ status: 200, body: { status: "failed", reason: "busy" } });
  expect(await stands({ status: "failed" })).toEqual({ status: 200, body: { status: "failed", reason: "internal" } });
  expect(await stands({ status: "cancelled" })).toEqual({ status: 409, body: { error: "customer_off" } });
});

it("answers a body it can't use with 400, or 413 when it is too long", async () => {
  const f = fixture({ one: on() });
  expect(await f.ask(Object.assign(new Error("invalid JSON body"), { status: 400 }))).toEqual({ status: 400, body: { error: "invalid_request" } });
  expect(await f.ask(Object.assign(new Error("body too large"), { status: 413 }))).toEqual({ status: 413, body: { error: "body_too_large" } });
  const add = (more: object) => f.ask({ customer: "south", name: "Piper", modelSelection: { instanceId: "claude", model: "sonnet" }, ...more }, "/api/customers");
  for (const name of ["Pi\u0007per", "Pi\nper", "x".repeat(101), " "]) expect(await add({ name }), JSON.stringify(name)).toMatchObject({ status: 400, body: { error: "invalid_request" } });
  expect(await add({ instructions: "é".repeat(12_001) })).toMatchObject({ status: 400, body: { error: "instructions_too_long" } });
  expect(await add({ modelSelection: { instanceId: "other", model: "small" } })).toMatchObject({ status: 409, body: { error: "engine_cannot" } });
  expect(await add({}), "what the bot's own route refuses, in its words").toMatchObject({ status: 400, body: { error: "refused", words: "name must fit on one line" } });
});

it("takes no change while a bot could have pressed it, and still shows the list", async () => {
  const f = fixture({ one: on() });
  f.botArrives();
  const refused = { status: 409, body: { error: "bot_on_page", message: expect.stringContaining("nothing was changed") } };
  for (const action of ["pause", "resume", "keys", "remove"]) expect(await f.change(action, { botId: "one", confirm: "north" }), action).toEqual(refused);
  expect(await f.ask({ customer: "south", name: "Alma", modelSelection: { instanceId: "claude", model: "m" } }, "/api/customers")).toEqual(refused);
  expect(await f.ask({ customer: "north", botId: "one", message: "hi" }, "/api/customers/test")).toEqual(refused);
  expect(f.did()).toEqual([]);
  expect(f.sendTest).not.toHaveBeenCalled();
  expect(await f.ask(undefined, "/api/customers", "GET")).toMatchObject({ status: 200, body: { locked: null, customers: [{ id: "north", bots: [{ state: "on" }] }] } });
});

it("says when the bots' sandbox is off, and nothing about one that holds", async () => {
  const f = fixture({ one: on() });
  const view = async () => (await f.ask(undefined, "/api/customers", "GET")).body;
  expect(await view()).not.toHaveProperty("sandboxOff");
  f.sandboxGoes();
  expect(await view()).toMatchObject({ shown: true, locked: null, sandboxOff: true });
});
