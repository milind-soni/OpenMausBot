import { afterEach, describe, expect, it, vi } from "vitest";

import type { brokerHarness, Installation } from "./test-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Harness = ReturnType<typeof brokerHarness>;
type Json = Record<string, any>;

const OLD = "trs_old_secret";
const WANTED = { gmail: "ac_wanted_gmail", slack: "ac_wanted_slack" };
const MULTI = { enable: true };

async function brokerWithOldSession(options: { config?: (owner: Installation) => Json; authConfigs?: Record<string, string>; recorded?: boolean; held?: boolean; migrations?: number; echoesUpgrades?: boolean } = {}) {
  vi.resetModules();
  const { brokerHarness } = await import("./test-harness");
  const h = brokerHarness({ migrations: options.migrations });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  const owner = await h.install();
  const authConfigs = options.authConfigs ?? {};
  const config = options.config?.(owner);
  if (config) h.composio.sessions.set(OLD, { id: OLD, user_id: owner.userId, sandbox: false });
  if (options.held !== false) h.d1.db.prepare("UPDATE installations SET session_id = ? WHERE id = ?").run(OLD, owner.id);
  if (options.recorded) h.d1.db.prepare("UPDATE installations SET sandbox_off_session_id = ? WHERE id = ?").run(OLD, owner.id);
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const response = await h.composio.fetchImpl(input, init);
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/auth_configs")) {
      return Response.json({ items: Object.entries(authConfigs).map(([slug, id]) => ({ id, toolkit: { slug }, status: "ENABLED" })) });
    }
    if (options.echoesUpgrades === false && /\/tool_router\/session(\/[^/]+)?$/.test(pathname)) {
      const session = await response.json() as Json;
      const { multi_account: _multi, auth_configs: _auth, ...rest } = session.config ?? {};
      return Response.json({ ...session, config: rest }, { status: response.status });
    }
    if (config && pathname.endsWith(`/tool_router/session/${OLD}`)) return Response.json({ ...await response.json() as Json, config });
    return response;
  });
  const lines = () => log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("Session replaced"));
  return { h, owner, lines, made: () => sessionsMade(h) };
}

const sessionsMade = (h: Harness) => h.composio.calls.filter((call) => call.method === "POST" && call.path === "/tool_router/session").length;
const list = (h: Harness, owner: Installation) =>
  h.call(owner, "/v1/mcp", { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });

const CASES: Array<{ why: string[]; options: Parameters<typeof brokerWithOldSession>[0] }> = [
  { why: ["none_yet"], options: { held: false } },
  { why: ["gone"], options: { recorded: true } },
  { why: ["user_absent"], options: { recorded: true, config: () => ({ multi_account: MULTI }) } },
  { why: ["user_differs"], options: { recorded: true, config: () => ({ user_id: "omb_someone_else", multi_account: MULTI }) } },
  { why: ["multi_account_absent"], options: { recorded: true, config: (owner) => ({ user_id: owner.userId }) } },
  { why: ["auth_config_absent"], options: { recorded: true, authConfigs: WANTED, config: (owner) => ({ user_id: owner.userId, multi_account: MULTI, auth_configs: { gmail: WANTED.gmail } }) } },
  { why: ["auth_config_differs"], options: { recorded: true, authConfigs: WANTED, config: (owner) => ({ user_id: owner.userId, multi_account: MULTI, auth_configs: { ...WANTED, slack: "ac_old_slack" } }) } },
  { why: ["sandbox_on"], options: { recorded: true, config: (owner) => ({ user_id: owner.userId, multi_account: MULTI, workbench: { enable: true } }) } },
  { why: ["sandbox_unrecorded"], options: { config: (owner) => ({ user_id: owner.userId, multi_account: MULTI }) } },
  {
    why: ["user_differs", "multi_account_absent", "auth_config_absent", "auth_config_differs", "sandbox_unrecorded"],
    options: { authConfigs: WANTED, config: () => ({ user_id: "omb_someone_else", auth_configs: { gmail: "ac_old_gmail" } }) },
  },
];

it.each(["user_absent", "user_differs", "multi_account_absent"])("a Session replaced for %s is not used while Composio cannot make another", async (code) => {
  const { h, owner } = await brokerWithOldSession(CASES.find(({ why }) => why.join() === code)!.options);
  h.composio.fail(503, (call) => call.method === "POST" && call.path === "/tool_router/session");
  expect((await list(h, owner)).status).toBe(503);
  expect(h.composio.calls.filter((call) => call.path.endsWith("/mcp"))).toEqual([]);
});

describe("the log line that says why a Session was replaced", () => {
  it.each(CASES)("says $why, once, and nothing that identifies anyone", async ({ why, options }) => {
    const { h, owner, lines, made } = await brokerWithOldSession(options);
    expect((await list(h, owner)).status).toBe(200);
    expect(made()).toBe(1);
    expect(lines()).toHaveLength(1);
    expect(JSON.parse(lines()[0]!)).toEqual({ message: "Session replaced", why, recorded: options?.recorded === true, madeByThisIsolate: false });
    const row = h.d1.rows<{ session_id: string }>("SELECT * FROM installations WHERE id = ?", owner.id)[0]!;
    for (const secret of [owner.id, owner.token, owner.userId, OLD, row.session_id, "omb_", "trs_", "ac_", "ak_test", "http", "gmail", "slack"]) {
      expect(lines()[0]).not.toContain(secret);
    }
    const later = Date.now() + 6 * 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    expect((await list(h, owner)).status).toBe(200);
    expect(made()).toBe(1);
    expect(lines()).toHaveLength(1);
  });

  it("says when this isolate made the Session that went missing", async () => {
    const { h, owner, lines, made } = await brokerWithOldSession({ held: false });
    await list(h, owner);
    h.composio.sessions.clear();
    await list(h, owner);
    expect(made()).toBe(2);
    expect(JSON.parse(lines()[1]!)).toEqual({ message: "Session replaced", why: ["gone"], recorded: true, madeByThisIsolate: true });
  });

  it("says nothing about a Session this isolate made when Composio leaves out the upgrades it asked for", async () => {
    const { h, owner, lines, made } = await brokerWithOldSession({ held: false, authConfigs: WANTED, echoesUpgrades: false });
    await list(h, owner);
    const lookups = () => h.composio.calls.filter((call) => call.method === "GET" && call.path.startsWith("/tool_router/session/")).length;
    const before = lookups();
    const later = Date.now() + 6 * 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    expect((await list(h, owner)).status).toBe(200);
    expect(lookups()).toBe(before + 1);
    expect(made()).toBe(1);
    expect(lines().map((line) => JSON.parse(line).why)).toEqual([["none_yet"]]);
  });

  it("does not call a Session recorded on a database without the column", async () => {
    const { h, owner, lines } = await brokerWithOldSession({ migrations: 6 });
    await list(h, owner);
    expect(JSON.parse(lines()[0]!)).toMatchObject({ why: ["gone"], recorded: false });
  });

  it("says nothing while a Session that could not be replaced for its sandbox waits to be tried again", async () => {
    const { h, owner, lines, made } = await brokerWithOldSession({ config: (one) => ({ user_id: one.userId, multi_account: MULTI, workbench: { enable: true } }) });
    h.composio.fail(503, (call) => call.method === "POST" && call.path === "/tool_router/session");
    await list(h, owner);
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => start + 6 * 60_000);
    await list(h, owner);
    expect([made(), lines().length]).toEqual([1, 1]);
    now.mockImplementation(() => start + 17 * 60_000);
    await list(h, owner);
    expect([made(), lines().length]).toEqual([2, 2]);
  });
});
