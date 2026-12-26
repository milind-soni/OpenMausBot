import "../testing/scrub-ambient-omb-env.ts";

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { FailureCode } from "../platform/failure.ts";
import { tryBot, tryLines, type TryResult } from "./platform-try.ts";

type Rec = Record<string, any>;
const KEY = "omp_backend-test";
const PATH = "/hooks/platform/v1/north-sales";
let server: Server;
let port: number;
let calls: Array<{ line: string; headers: Rec; body?: Rec }>;
/** What each look at the run answers, the submission first. */
let runs: Array<{ status: number; body: Rec }>;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    calls.push({ line: `${req.method} ${req.url}`, headers: req.headers, ...(raw ? { body: JSON.parse(raw) } : {}) });
    const send = (status: number, body: Rec) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/elsewhere/installation") return send(200, { hello: "another site" });
    if (!req.headers.authorization) return send(401, { error: "unauthorized" });
    const next = runs.length > 1 ? runs.shift()! : runs[0]!;
    send(next.status, next.body);
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  port = (server.address() as AddressInfo).port;
});
beforeEach(() => { calls = []; });
afterAll(async () => { await new Promise((done) => server.close(done)); });

const issued = (endpoint = `http://127.0.0.1:${port}${PATH}`) => ({ endpoint, tenant: "north", key: KEY });
const quick = { pollMs: 1, env: {} };
/** Nothing outside this machine answers, as on a server that cannot reach its own public name. */
const noPublic: typeof fetch = (url, init) => String(url).startsWith("https:") ? Promise.reject(new TypeError("fetch failed")) : fetch(url, init);

describe("the test message", () => {
  it("goes through the issued endpoint with the new key, waits for the run and brings back the reply", async () => {
    runs = [{ status: 202, body: { id: "r-1", status: "starting" } }, { status: 200, body: { id: "r-1", status: "running" } }, { status: 200, body: { id: "r-1", status: "completed", reply: "Hello." } }];
    expect(await tryBot(issued(), "http://127.0.0.1:8799", quick)).toEqual({ status: "completed", via: "public", reply: "Hello." });
    expect(calls.map(({ line }) => line)).toEqual([`GET ${PATH}/installation`, `POST ${PATH}/runs`, `GET ${PATH}/runs/r-1`, `GET ${PATH}/runs/r-1`]);
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[1]!.headers).toMatchObject({ authorization: `Bearer ${KEY}`, "x-omb-tenant": "north", "idempotency-key": expect.stringMatching(/^[\w-]{36}$/) });
    expect(calls[1]!.body).toEqual({ subject: "setup-test", resource: "setup-test", message: "This is a setup test. Reply with one short sentence." });
  });

  it("reports a failure code, a refusal, a question and a reply that does not come, and never throws", async () => {
    const cases: Array<[number, Rec, TryResult]> = [
      [200, { id: "r", status: "failed", failure: "engine_auth" }, { status: "failed", via: "public", failure: "engine_auth" }],
      [200, { id: "r", status: "failed" }, { status: "failed", via: "public", failure: "internal" }],
      [200, { id: "r", status: "operator_required" }, { status: "operator_required", via: "public" }],
      [403, { error: "unavailable" }, { status: "refused", via: "public", failure: "unavailable" }],
    ];
    for (const [status, body, result] of cases) {
      runs = [{ status, body }];
      expect(await tryBot(issued(), "http://127.0.0.1:8799", quick)).toEqual(result);
    }
    runs = [{ status: 200, body: { id: "r", status: "running" } }];
    expect(await tryBot(issued(), "http://127.0.0.1:8799", { ...quick, waitMs: 0 })).toEqual({ status: "no_reply", via: "public" });
  });

  it("uses the receiver on this machine when the public address does not answer, by OMB_WEBHOOK_PORT or the port after the server's", async () => {
    runs = [{ status: 200, body: { id: "r-1", status: "completed", reply: "Hi" } }];
    const far = issued(`https://maus.example.test${PATH}`);
    for (const [serverUrl, env] of [["http://127.0.0.1:8799", { OMB_WEBHOOK_PORT: String(port) }], [`http://127.0.0.1:${port - 1}`, {}]] as const) {
      const tried = await tryBot(far, serverUrl, { ...quick, env, fetch: noPublic });
      expect(tried).toEqual({ status: "completed", via: "loopback", reply: "Hi" });
      expect(tryLines(tried, { botId: "north-sales", endpoint: far.endpoint })).toEqual(['Test message: the bot replied "Hi"',
        "warning: this server could not reach its own address, https://maus.example.test, so the test went through this machine instead. Check that address from another computer."]);
    }
    // Told to use a server elsewhere, there is no receiver on this machine to try.
    expect(await tryBot(far, "https://admin.example.test", { ...quick, env: { OMB_WEBHOOK_PORT: String(port) }, fetch: noPublic })).toEqual({ status: "unreachable" });
  });

  it("never sends the key to an address that is not the platform, or over plain http to another machine", async () => {
    expect(await tryBot(issued(`http://127.0.0.1:${port}/elsewhere`), "https://admin.example.test", quick)).toEqual({ status: "unreachable" });
    const asked: string[] = [];
    const spy: typeof fetch = (url) => { asked.push(String(url)); return Promise.reject(new TypeError("fetch failed")); };
    expect(await tryBot(issued(`http://maus.example.test${PATH}`), "https://admin.example.test", { ...quick, fetch: spy })).toEqual({ status: "unreachable" });
    expect(asked).toEqual([]);
    expect(calls.every(({ headers }) => headers.authorization === undefined)).toBe(true);
  });
});

describe("what it says", () => {
  const at = { botId: "north-sales", instanceId: "openai", endpoint: "https://maus.example.test/x" };

  it("gives every code the server sends its own fix, and says the bot and its keys are saved", () => {
    // Closed on the server's side (server/platform/failure.ts): a code added there does not compile here until it has words.
    const words: Record<FailureCode, string> = { engine_auth: "--rotate", engine_missing: "--install",
      model_unknown: "openmausbot set-model north-sales --model INSTANCE/MODEL", provider_limit: "Check your account there", timeout: "took too long", internal: "log has the cause",
      busy: "busy with other conversations", usage_limit: "admin.usage.setLimits", spend_cap: "under Settings → Spending" };
    for (const [failure, fix] of Object.entries(words)) expect(tryLines({ status: "failed", failure, via: "public" }, at)[0]).toContain(fix);
    const said = Object.keys(words).map((failure) => tryLines({ status: "failed", failure, via: "public" }, at)[0]!);
    expect(new Set(said.map((text) => text.replace(/\([a-z_]+\)/, ""))).size).toBe(Object.keys(words).length);
    for (const text of said) expect(text).toMatch(/^warning: the test message failed .* The bot and its keys are saved\.$/);
    expect(tryLines({ status: "failed", failure: "engine_auth", via: "public" }, { ...at, instanceId: "claude", instead: "claudeApi/c-1" })[0])
      .toContain("Use that: openmausbot set-model north-sales --model claudeApi/c-1. The bot and its keys are saved.");
  });
});
