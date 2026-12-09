import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CloudflareAPI, CloudflareAPIError, type CloudflareFetch } from "../src/cloudflare-api";
import { createAuth } from "../src/auth";
import { readConfig } from "../src/config";
import { cleanupEndpointRow, sweepManagedEndpointCleanup } from "../src/endpoints";
import { createWorker } from "../src/index";
import { forgetCachedCapacity } from "../src/tunnel-capacity";
import { rolloutBucket } from "../src/relay";
import { forgetTunnelRelease, releaseTunnels } from "../src/tunnel-release";

const BASE_URL = "https://auth.openmausbot.test";
const CONNECTOR_TOKEN = "eyJhbGciOiJIUzI1NiJ9.test-only-connector-token.signature";
/** An endpoint whose hostname is not under its account's suffix refuses to act. */
const HOST_SUFFIX = env.COMPANION_HOST_SUFFIX;
const PRIMARY_ACCOUNT = env.CLOUDFLARE_ACCOUNT_ID;

interface CallOptions {
  body?: unknown;
  contentType?: string;
  env?: Env;
  method?: string;
  rawBody?: string;
  token?: string;
}

type TestWorker = ReturnType<typeof createWorker>;

async function call(worker: TestWorker, path: string, options: CallOptions = {}) {
  const headers = new Headers();
  if (options.token) headers.set("authorization", `Bearer ${options.token}`);
  let body: string | undefined;
  if (options.rawBody !== undefined) body = options.rawBody;
  else if (options.body !== undefined) body = JSON.stringify(options.body);
  if (body !== undefined) headers.set("content-type", options.contentType ?? "application/json");
  const request = new Request(`${BASE_URL}${path}`, {
    body,
    headers,
    method: options.method ?? "GET",
  });
  const ctx = createExecutionContext();
  const response = await worker.fetch(request, options.env ?? env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

const STATEMENT = Symbol("statement");

interface CountedStatement {
  label: string;
  statement: D1PreparedStatement;
}

/** "SELECT installation_endpoints", "UPDATE installations", ... */
function statementLabel(sql: string): string {
  const words = sql.trim().split(/\s+/);
  const verb = words[0]?.toUpperCase() ?? "";
  const table = verb === "UPDATE" ? words[1] : /\b(?:FROM|INTO)\s+"?(\w+)/i.exec(sql)?.[1];
  return `${verb} ${table ?? "?"}`;
}

/** A batch is one round trip, as in production. */
function countingD1() {
  const trips: string[][] = [];
  const wrap = (statement: D1PreparedStatement, label: string): D1PreparedStatement => new Proxy(statement, {
    get(target, property) {
      if (property === STATEMENT) return { label, statement: target } satisfies CountedStatement;
      if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values), label);
      if (property === "first" || property === "all" || property === "run" || property === "raw") {
        return (...args: unknown[]) => {
          trips.push([label]);
          return (target[property] as (...rest: unknown[]) => unknown).apply(target, args);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => wrap(target.prepare(sql), statementLabel(sql));
      if (property === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const counted = statements.map((each) => (each as unknown as Record<symbol, CountedStatement>)[STATEMENT]);
          trips.push(counted.map((each) => each.label));
          return target.batch(counted.map((each) => each.statement));
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { env: { ...env, DB: db } as Env, trips };
}

async function runScheduledCleanup(
  worker: TestWorker,
  vars: Record<string, string> = {},
): Promise<void> {
  const controller = createScheduledController({
    cron: "*/5 * * * *",
    scheduledTime: Date.now(),
  });
  const ctx = createExecutionContext();
  await worker.scheduled(controller, { ...env, ...vars } as Env, ctx);
  await waitOnExecutionContext(ctx);
}

async function signIn(worker: TestWorker, email: string) {
  const ctx = createExecutionContext();
  const auth = createAuth(env, ctx, readConfig(env), crypto.randomUUID());
  const otp = await auth.api.createVerificationOTP({ body: { email, type: "sign-in" } });
  await waitOnExecutionContext(ctx);
  const response = await call(worker, "/api/auth/sign-in/email-otp", {
    body: { email, name: "Endpoint owner", otp },
    method: "POST",
  });
  expect(response.status).toBe(200);
  const token = response.headers.get("set-auth-token");
  if (!token) throw new Error("missing account bearer");
  const body = await response.json<{ user: { id: string } }>();
  return { token, userId: body.user.id };
}

async function createInstallation(
  worker: TestWorker,
  accountToken: string,
  clientInstanceId: string,
  appVersion?: string,
) {
  const response = await call(worker, "/v1/installations", {
    body: { clientInstanceId, name: "Managed Mac", platform: "darwin", appVersion },
    method: "POST",
    token: accountToken,
  });
  expect(response.status).toBe(201);
  return response.json<{
    credential: string;
    installation: { id: string };
  }>();
}

interface FakeTunnel {
  configSrc?: string;
  conns_active_at?: string | null;
  conns_inactive_at?: string | null;
  created_at?: string;
  id: string;
  name: string;
  status?: string;
}

interface FakeDNSRecord {
  content: string;
  id: string;
  name: string;
  proxied: boolean;
  type: string;
}

interface Gate {
  entered: Promise<void>;
  operation: string;
  release: () => void;
  wait: Promise<void>;
}

function jsonResult(result: unknown, status = 200): Response {
  return Response.json({ errors: [], messages: [], result, success: true }, { status });
}

function jsonPage(result: unknown[], page: number, perPage: number, totalCount: number): Response {
  return Response.json({
    errors: [],
    messages: [],
    result,
    result_info: { count: result.length, page, per_page: perPage, total_count: totalCount },
    success: true,
  });
}

function tunnelJSON(tunnel: FakeTunnel) {
  const { configSrc, ...fields } = tunnel;
  return { ...fields, config_src: configSrc ?? "cloudflare", deleted_at: null };
}

function jsonNotFound(): Response {
  return Response.json({
    errors: [{ code: 1_003, message: "not found" }],
    messages: [],
    result: null,
    success: false,
  }, { status: 404 });
}

class FakeCloudflare {
  readonly calls: Array<{ authorization: string | null; body: unknown; method: string; url: string }> = [];
  readonly configurations = new Map<string, unknown>();
  readonly dns = new Map<string, FakeDNSRecord>();
  readonly failures = new Set<string>();
  readonly failuresAfterApply = new Set<string>();
  /** Provider error codes returned (HTTP 400) for an operation. */
  readonly providerErrors = new Map<string, number>();
  readonly rateLimited = new Set<string>();
  /** Operations the API token lacks a permission for (HTTP 403, code 10000). */
  readonly forbidden = new Set<string>();
  /** Retry-After header sent with a rate-limited response, if any. */
  rateLimitRetryAfter: string | null = null;
  readonly afterHooks = new Map<string, () => void>();
  readonly tunnels = new Map<string, FakeTunnel>();
  /** Tunnel IDs with a connector up: a plain delete answers error 1022. */
  readonly connectedTunnels = new Set<string>();
  /** Connection cleanups after which cloudflared is back before the next request. */
  reconnectsAfterCleanup = 0;
  /** Whether `?cascade=true` deletes a connected tunnel. The API reference
   * does not list it, so by default it is ignored. */
  cascadeHonoured = false;
  dnsTotalCount: number | null = null;
  tunnelTotalCount: number | null = null;
  /** Answer the account-wide tunnel listing without `result_info`. */
  omitTunnelTotal = false;
  private counter = 1;
  private gate: Gate | null = null;

  /** Tunnel and DNS record IDs are unique across accounts in D1, so a second
   * fake account mints its own (`b0000000-...`, `dns-b...`). */
  constructor(private readonly idPrefix = "1") {}

  pauseNext(operation: string): { entered: Promise<void>; release: () => void } {
    let markEntered: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    this.gate = { entered, operation, release, wait };
    this.markGateEntered = markEntered;
    return { entered, release };
  }

  private markGateEntered: () => void = () => undefined;

  private async before(operation: string): Promise<Response | null> {
    if (this.gate?.operation === operation) {
      const gate = this.gate;
      this.gate = null;
      this.markGateEntered();
      await gate.wait;
    }
    if (this.rateLimited.has(operation)) {
      return Response.json({
        errors: [{ code: 971, message: "Please wait and consider throttling your request speed" }],
        messages: [],
        result: null,
        success: false,
      }, {
        headers: this.rateLimitRetryAfter === null ? {} : { "retry-after": this.rateLimitRetryAfter },
        status: 429,
      });
    }
    if (this.forbidden.has(operation)) {
      return Response.json({
        errors: [{ code: 10_000, message: "Authentication error" }],
        messages: [],
        result: null,
        success: false,
      }, { status: 403 });
    }
    const providerError = this.providerErrors.get(operation);
    if (providerError !== undefined) {
      return Response.json({
        errors: [{ code: providerError, message: "quota" }],
        messages: [],
        result: null,
        success: false,
      }, { status: 400 });
    }
    if (this.failures.has(operation)) {
      return Response.json({
        errors: [{ code: 10_000, message: `${CONNECTOR_TOKEN} must stay redacted` }],
        messages: [],
        result: null,
        success: false,
      }, { status: 500 });
    }
    return null;
  }

  private nextTunnelId(): string {
    const tail = this.counter.toString(16).padStart(12, "0");
    this.counter += 1;
    return `${this.idPrefix}0000000-0000-4000-8000-${tail}`;
  }

  private after(operation: string): void {
    this.afterHooks.get(operation)?.();
    if (this.failuresAfterApply.has(operation)) {
      throw new Error(`simulated ambiguous ${operation} result`);
    }
  }

  readonly fetch: CloudflareFetch = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const method = init.method ?? "GET";
    const headers = new Headers(init.headers);
    let body: unknown = null;
    if (typeof init.body === "string") body = JSON.parse(init.body) as unknown;
    this.calls.push({
      authorization: headers.get("authorization"),
      body,
      method,
      url: url.toString(),
    });

    if (method === "GET" && url.pathname.endsWith("/cfd_tunnel") && !url.searchParams.has("name")) {
      const failed = await this.before("scan_tunnels");
      if (failed) return failed;
      const page = Number(url.searchParams.get("page") ?? "1");
      const perPage = Number(url.searchParams.get("per_page") ?? "20");
      const all = [...this.tunnels.values()];
      const slice = all.slice((page - 1) * perPage, page * perPage).map(tunnelJSON);
      if (this.omitTunnelTotal) return jsonResult(slice);
      return jsonPage(slice, page, perPage, this.tunnelTotalCount ?? all.length);
    }
    if (method === "GET" && url.pathname.endsWith("/cfd_tunnel")) {
      const failed = await this.before("list_tunnels");
      if (failed) return failed;
      const tunnel = this.tunnels.get(url.searchParams.get("name") ?? "");
      return jsonResult(tunnel ? [tunnelJSON(tunnel)] : []);
    }
    if (method === "GET" && /\/cfd_tunnel\/[^/]+$/.test(url.pathname)) {
      const failed = await this.before("get_tunnel");
      if (failed) return failed;
      const id = url.pathname.split("/").at(-1);
      const tunnel = [...this.tunnels.values()].find((candidate) => candidate.id === id);
      return tunnel ? jsonResult(tunnelJSON(tunnel)) : jsonNotFound();
    }
    if (method === "POST" && url.pathname.endsWith("/cfd_tunnel")) {
      const failed = await this.before("create_tunnel");
      if (failed) return failed;
      if (!body || typeof body !== "object" || !("name" in body) || typeof body.name !== "string") {
        throw new Error("unexpected tunnel body");
      }
      const tunnel: FakeTunnel = {
        conns_active_at: null,
        conns_inactive_at: null,
        created_at: new Date().toISOString(),
        id: this.nextTunnelId(),
        name: body.name,
        status: "inactive",
      };
      this.tunnels.set(tunnel.name, tunnel);
      this.after("create_tunnel");
      return jsonResult(tunnelJSON(tunnel));
    }
    if (method === "PUT" && url.pathname.endsWith("/configurations")) {
      const failed = await this.before("configure_tunnel");
      if (failed) return failed;
      const tunnelId = url.pathname.split("/").at(-2) ?? "";
      this.configurations.set(tunnelId, body);
      if (!body || typeof body !== "object" || !("config" in body)) throw new Error("unexpected config body");
      return jsonResult({ config: body.config });
    }
    if (method === "GET" && url.pathname.endsWith("/dns_records") && !url.searchParams.has("name.exact")) {
      const failed = await this.before("count_dns");
      if (failed) return failed;
      const perPage = Number(url.searchParams.get("per_page") ?? "100");
      const all = [...this.dns.values()];
      return jsonPage(all.slice(0, perPage), 1, perPage, this.dnsTotalCount ?? all.length);
    }
    if (method === "GET" && url.pathname.endsWith("/dns_records")) {
      const failed = await this.before("list_dns");
      if (failed) return failed;
      const record = this.dns.get(url.searchParams.get("name.exact") ?? "");
      return jsonResult(record ? [record] : []);
    }
    if (method === "GET" && url.pathname.includes("/dns_records/")) {
      const id = url.pathname.split("/").at(-1);
      const record = [...this.dns.values()].find((candidate) => candidate.id === id);
      return record ? jsonResult(record) : jsonNotFound();
    }
    if (method === "POST" && url.pathname.endsWith("/dns_records")) {
      const failed = await this.before("create_dns");
      if (failed) return failed;
      if (
        !body
        || typeof body !== "object"
        || !("name" in body)
        || !("content" in body)
        || typeof body.name !== "string"
        || typeof body.content !== "string"
      ) throw new Error("unexpected DNS body");
      const record: FakeDNSRecord = {
        content: body.content,
        id: `dns-${this.idPrefix}${this.counter++}`,
        name: body.name,
        proxied: true,
        type: "CNAME",
      };
      this.dns.set(record.name, record);
      this.after("create_dns");
      return jsonResult(record);
    }
    if (method === "PATCH" && url.pathname.includes("/dns_records/")) {
      const failed = await this.before("update_dns");
      if (failed) return failed;
      if (
        !body
        || typeof body !== "object"
        || !("name" in body)
        || !("content" in body)
        || typeof body.name !== "string"
        || typeof body.content !== "string"
      ) throw new Error("unexpected DNS update body");
      const record: FakeDNSRecord = {
        content: body.content,
        id: url.pathname.split("/").at(-1) ?? "dns-missing",
        name: body.name,
        proxied: true,
        type: "CNAME",
      };
      this.dns.set(record.name, record);
      this.after("update_dns");
      return jsonResult(record);
    }
    if (method === "GET" && url.pathname.endsWith("/token")) {
      const failed = await this.before("get_token");
      if (failed) return failed;
      return jsonResult(CONNECTOR_TOKEN);
    }
    if (method === "DELETE" && url.pathname.includes("/dns_records/")) {
      const failed = await this.before("delete_dns");
      if (failed) return failed;
      const id = url.pathname.split("/").at(-1);
      for (const [name, record] of this.dns) {
        if (record.id === id) this.dns.delete(name);
      }
      this.after("delete_dns");
      return Response.json({ result: { id } });
    }
    if (method === "DELETE" && url.pathname.endsWith("/connections")) {
      const failed = await this.before("cleanup_connections");
      if (failed) return failed;
      const id = url.pathname.split("/").at(-2) ?? "";
      this.connectedTunnels.delete(id);
      if (this.reconnectsAfterCleanup > 0) {
        this.reconnectsAfterCleanup -= 1;
        this.connectedTunnels.add(id);
      }
      return jsonResult({});
    }
    if (method === "DELETE" && url.pathname.includes("/cfd_tunnel/")) {
      const failed = await this.before("delete_tunnel");
      if (failed) return failed;
      const id = url.pathname.split("/").at(-1);
      const cascade = this.cascadeHonoured && url.searchParams.get("cascade") === "true";
      if (id && this.connectedTunnels.has(id) && !cascade) {
        return Response.json({
          errors: [{ code: 1_022, message: "Cannot delete a tunnel with active connections" }],
          messages: [],
          result: null,
          success: false,
        }, { status: 400 });
      }
      if (id) this.connectedTunnels.delete(id);
      for (const [name, tunnel] of this.tunnels) {
        if (tunnel.id === id) this.tunnels.delete(name);
      }
      return jsonResult({ id });
    }
    throw new Error(`unexpected Cloudflare request: ${method} ${url.pathname}`);
  };
}

function isCapacityRead(entry: { method: string; url: string }): boolean {
  const url = new URL(entry.url);
  return entry.method === "GET" && (
    (url.pathname.endsWith("/cfd_tunnel") && !url.searchParams.has("name"))
    || (url.pathname.endsWith("/dns_records") && !url.searchParams.has("name.exact"))
  );
}

/** Provider calls made by provisioning or cleanup, excluding the cron's
 * two read-only capacity requests. */
function cleanupCalls(cloudflare: FakeCloudflare) {
  return cloudflare.calls.filter((entry) => !isCapacityRead(entry));
}

describe("Cloudflare API response contracts", () => {
  it("does not rebind the Worker fetch receiver", async () => {
    let receiver: unknown = "not-called";
    const fetcher: CloudflareFetch = function (this: unknown) {
      // oxlint-disable-next-line typescript/no-this-alias -- the test records the receiver
      receiver = this;
      return Promise.resolve(jsonResult([]));
    };
    const api = new CloudflareAPI(readConfig(env).cloudflare, fetcher);

    await expect(api.listTunnels("receiver-probe")).resolves.toEqual([]);
    expect(receiver).toBeUndefined();
  });

  it("keeps redirects manual and rejects them without forwarding credentials", async () => {
    const fetcher = vi.fn<CloudflareFetch>(async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      return new Response(null, {
        headers: { location: "https://redirect.invalid/capture-token" },
        status: 302,
      });
    });
    const api = new CloudflareAPI(readConfig(env).cloudflare, fetcher);

    await expect(api.listTunnels("redirect-probe")).rejects.toMatchObject({
      code: "cf_http_302",
      status: 302,
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("preserves the network error contract for genuine fetch rejection", async () => {
    const api = new CloudflareAPI(readConfig(env).cloudflare, async () => {
      throw new TypeError("simulated connection failure");
    });

    await expect(api.listTunnels("network-probe")).rejects.toMatchObject({
      code: "cf_network",
      status: null,
    });
  });

  it("accepts the documented result-only DNS delete response and validates its ID", async () => {
    const api = new CloudflareAPI(readConfig(env).cloudflare, async () => (
      Response.json({ result: { id: "dns-record-1" } })
    ));
    await expect(api.deleteDNSRecord("dns-record-1")).resolves.toBeUndefined();

    const mismatched = new CloudflareAPI(readConfig(env).cloudflare, async () => (
      Response.json({ result: { id: "other-record" } })
    ));
    const mismatchError = await mismatched.deleteDNSRecord("dns-record-1")
      .then(() => null, (error: unknown) => error);
    expect(mismatchError).toBeInstanceOf(CloudflareAPIError);
    expect(mismatchError).toMatchObject({
      code: "cf_invalid_response",
    });
  });

  it("keeps result-only success narrow and preserves provider error parsing", async () => {
    const resultOnly = new CloudflareAPI(readConfig(env).cloudflare, async () => (
      Response.json({ result: { id: "10000000-0000-4000-8000-000000000001" } })
    ));
    await expect(resultOnly.deleteTunnel("10000000-0000-4000-8000-000000000001"))
      .rejects.toMatchObject({ code: "cf_http_200" });

    const failed = new CloudflareAPI(readConfig(env).cloudflare, async () => Response.json({
      errors: [{ code: 10_000 }],
      result: null,
    }, { status: 500 }));
    await expect(failed.deleteDNSRecord("dns-record-1")).rejects.toMatchObject({
      code: "cf_api_10000",
      status: 500,
    });
  });
});

describe("installation check-in round trips", () => {
  const CHECK_IN = [
    ["SELECT installation_credentials"],
    ["UPDATE installation_credentials", "UPDATE installations"],
  ];
  const checkIns = (installationId: string) => env.DB.prepare(
    `SELECT c.last_used_at, i.last_seen_at
       FROM installation_credentials c JOIN installations i ON i.id = c.installation_id
      WHERE i.id = ?`,
  ).bind(installationId).first<{ last_seen_at: number | null; last_used_at: number | null }>();

  it("reads the endpoint in the same D1 batch that records the check-in", async () => {
    const worker = createWorker(new FakeCloudflare().fetch);
    const owner = await signIn(worker, "lookup-trips@example.com");
    const installation = await createInstallation(worker, owner.token, "lookup-trips");
    const id = installation.installation.id;
    const counted = countingD1();
    const lookup = async () => {
      counted.trips.length = 0;
      const response = await call(worker, "/v1/installations/self/endpoint", {
        env: counted.env,
        token: installation.credential,
      });
      return { body: await response.text(), status: response.status, trips: [...counted.trips] };
    };
    const trips = [
      ["SELECT installation_credentials"],
      ["UPDATE installation_credentials", "UPDATE installations", "SELECT installation_endpoints"],
    ];

    expect(await lookup()).toEqual({ body: '{"endpoint":null}', status: 200, trips });

    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);
    await env.DB.batch([
      env.DB.prepare("UPDATE installation_credentials SET last_used_at = 1 WHERE installation_id = ?").bind(id),
      env.DB.prepare("UPDATE installations SET last_seen_at = 1 WHERE id = ?").bind(id),
    ]);
    const ready = await env.DB.prepare(
      `SELECT hostname, generation, updated_at, last_reconciled_at
         FROM installation_endpoints WHERE installation_id = ?`,
    ).bind(id).first<{ generation: number; hostname: string; last_reconciled_at: number; updated_at: number }>();
    if (!ready) throw new Error("endpoint row missing");
    const checkedInFrom = Date.now();
    expect(await lookup()).toEqual({
      body: JSON.stringify({
        endpoint: {
          url: `https://${ready.hostname}`,
          hostname: ready.hostname,
          status: "ready",
          generation: ready.generation,
          updatedAt: ready.updated_at,
          lastReconciledAt: ready.last_reconciled_at,
          lastErrorCode: null,
        },
      }),
      status: 200,
      trips,
    });
    const seen = await checkIns(id);
    expect(seen?.last_used_at).toBeGreaterThanOrEqual(checkedInFrom);
    expect(seen?.last_seen_at).toBeGreaterThanOrEqual(checkedInFrom);

    await env.DB.prepare("UPDATE installation_endpoints SET status = 'deleted' WHERE installation_id = ?")
      .bind(id).run();
    expect(await lookup()).toEqual({ body: '{"endpoint":null}', status: 200, trips });
  });

  it("rejects a wrong or revoked credential after one read and records nothing", async () => {
    const worker = createWorker(new FakeCloudflare().fetch);
    const owner = await signIn(worker, "lookup-denied@example.com");
    const installation = await createInstallation(worker, owner.token, "lookup-denied");
    const id = installation.installation.id;
    const counted = countingD1();
    const lookup = async (token: string) => {
      counted.trips.length = 0;
      const response = await call(worker, "/v1/installations/self/endpoint", { env: counted.env, token });
      return { status: response.status, trips: [...counted.trips] };
    };
    const before = await checkIns(id);

    // Same lookup ID with a different secret: the row is found, the hash is not.
    const credential = installation.credential;
    const wrongSecret = `${credential.slice(0, -1)}${credential.endsWith("A") ? "B" : "A"}`;
    expect(await lookup(wrongSecret)).toEqual({ status: 401, trips: [["SELECT installation_credentials"]] });
    expect(await lookup("invalid")).toEqual({ status: 401, trips: [] });
    expect((await call(worker, `/v1/installations/${id}`, { method: "DELETE", token: owner.token })).status)
      .toBe(204);
    expect(await lookup(credential)).toEqual({ status: 401, trips: [["SELECT installation_credentials"]] });
    expect(await checkIns(id)).toEqual(before);
  });

  it("leaves the check-in of other installation routes unchanged", async () => {
    const worker = createWorker(new FakeCloudflare().fetch);
    const owner = await signIn(worker, "lookup-others@example.com");
    const installation = await createInstallation(worker, owner.token, "lookup-others");
    const counted = countingD1();

    expect((await call(worker, "/v1/installations/self", {
      env: counted.env,
      token: installation.credential,
    })).status).toBe(200);
    expect(counted.trips).toEqual(CHECK_IN);

    counted.trips.length = 0;
    expect((await call(worker, "/v1/installations/self/endpoint", {
      env: counted.env,
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);
    expect(counted.trips.slice(0, 7)).toEqual([
      ...CHECK_IN,
      ["INSERT installation_action_rate_limits"],
      ["SELECT installation_endpoints"],
      ["INSERT installation_endpoints"],
      ["SELECT installation_endpoints"],
      ["SELECT managed_endpoint_account_capacity"],
    ]);
    expect(counted.trips.filter(([label]) => label === "SELECT managed_endpoint_account_capacity")).toHaveLength(1);
    counted.trips.length = 0;
    expect((await call(worker, "/v1/installations/self/endpoint", {
      env: counted.env,
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);
    expect(counted.trips.slice(0, 2)).toEqual(CHECK_IN);
    expect(counted.trips).toHaveLength(14);
  });

  it("records a reported app version in the check-in, and only when it changed", async () => {
    const worker = createWorker(new FakeCloudflare().fetch);
    const owner = await signIn(worker, "version-trips@example.com");
    const installation = await createInstallation(worker, owner.token, "version-trips", "0.1.102");
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);
    const counted = countingD1();
    const provision = async (body: unknown) => {
      counted.trips.length = 0;
      expect((await call(worker, "/v1/installations/self/endpoint", {
        body,
        env: counted.env,
        method: "POST",
        token: installation.credential,
      })).status).toBe(200);
      return [...counted.trips];
    };
    const version = async () => (await env.DB.prepare("SELECT app_version, updated_at FROM installations WHERE id = ?")
      .bind(installation.installation.id).first<{ app_version: string; updated_at: number }>());
    const registered = await version();

    const soloReleaseWrite = (trips: string[][]) => trips.filter((trip) => trip.length === 1 && trip[0] === "UPDATE installations");
    expect(soloReleaseWrite(await provision({ appVersion: "0.1.102" }))).toEqual([]);
    expect(await provision({})).toHaveLength(14);
    const changed = await provision({ appVersion: "0.1.103" });
    expect(changed).toHaveLength(14);
    expect(soloReleaseWrite(changed)).toEqual([]);
    expect(changed.some((trip) => trip.includes("UPDATE installation_credentials") && trip.includes("UPDATE installations"))).toBe(true);
    expect(await version()).toEqual({ app_version: "0.1.103", updated_at: registered?.updated_at });
  });
});

describe("managed companion endpoints", () => {
  it("allocates an opaque one-label endpoint, returns a raw connector token, and reconciles idempotently", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-success@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-success");

    const first = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(first.headers.get("access-control-allow-origin")).toBeNull();
    const firstPayload = await first.json<{
      connectorToken: string;
      endpoint: { generation: number; hostname: string; status: string; url: string };
    }>();
    expect(firstPayload.connectorToken).toBe(CONNECTOR_TOKEN);
    expect(firstPayload.endpoint).toMatchObject({ status: "ready" });
    const [opaqueLabel, ...suffixLabels] = firstPayload.endpoint.hostname.split(".");
    expect(opaqueLabel).toMatch(/^c-[0-9a-f]{32}$/);
    expect(suffixLabels.join(".")).toBe(readConfig(env).cloudflare.companionHostSuffix);
    expect(firstPayload.endpoint.url).toBe(`https://${firstPayload.endpoint.hostname}`);

    const tunnel = [...cloudflare.tunnels.values()][0];
    if (!tunnel) throw new Error("fake tunnel missing");
    expect(cloudflare.configurations.get(tunnel.id)).toEqual({
      config: {
        ingress: [
          { hostname: firstPayload.endpoint.hostname, service: "http://127.0.0.1:8812" },
          { service: "http_status:404" },
        ],
      },
    });
    expect(cloudflare.dns.get(firstPayload.endpoint.hostname)).toMatchObject({
      content: `${tunnel.id}.cfargotunnel.com`,
      proxied: true,
      type: "CNAME",
    });

    const stored = await env.DB.prepare(
      "SELECT * FROM installation_endpoints WHERE installation_id = ?",
    ).bind(installation.installation.id).first<Record<string, unknown>>();
    expect(stored).toMatchObject({
      status: "ready",
      tunnel_id: tunnel.id,
      last_error_code: null,
    });
    expect(JSON.stringify(stored)).not.toContain(CONNECTOR_TOKEN);
    expect(JSON.stringify(stored)).not.toContain("managed-success@example.com");

    const createCallsBefore = cloudflare.calls.filter((entry) => entry.method === "POST").length;
    const second = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(second.status).toBe(200);
    const secondPayload = await second.json<{
      connectorToken: string;
      endpoint: { generation: number; url: string };
    }>();
    expect(secondPayload.endpoint.url).toBe(firstPayload.endpoint.url);
    expect(secondPayload.endpoint.generation).toBe(firstPayload.endpoint.generation + 1);
    expect(secondPayload.connectorToken).toBe(CONNECTOR_TOKEN);
    expect(cloudflare.calls.filter((entry) => entry.method === "POST").length).toBe(createCallsBefore);

    const get = await call(worker, "/v1/installations/self/endpoint", {
      token: installation.credential,
    });
    const getText = await get.text();
    expect(get.status).toBe(200);
    expect(getText).toContain(firstPayload.endpoint.url);
    expect(getText).not.toContain(CONNECTOR_TOKEN);
  });

  it("keeps account and installation bearer boundaries separate and isolates installations", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const firstOwner = await signIn(worker, "managed-first@example.com");
    const secondOwner = await signIn(worker, "managed-second@example.com");
    const first = await createInstallation(worker, firstOwner.token, "managed-boundary-first");
    const second = await createInstallation(worker, secondOwner.token, "managed-boundary-second");

    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: firstOwner.token,
    })).status).toBe(401);
    expect((await call(worker, "/v1/installations/self/endpoint", { token: "invalid" })).status).toBe(401);

    const firstResponse = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: first.credential,
    });
    const secondResponse = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: second.credential,
    });
    const firstURL = (await firstResponse.json<{ endpoint: { url: string } }>()).endpoint.url;
    const secondURL = (await secondResponse.json<{ endpoint: { url: string } }>()).endpoint.url;
    expect(firstURL).not.toBe(secondURL);
  });

  it("adopts matching resources after an interrupted allocation without creating duplicates", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-adopt@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-adopt");
    const tunnelName = "omb-c-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const hostname = `c-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.${HOST_SUFFIX}`;
    const tunnel: FakeTunnel = {
      id: "20000000-0000-4000-8000-000000000001",
      name: tunnelName,
    };
    cloudflare.tunnels.set(tunnelName, tunnel);
    cloudflare.dns.set(hostname, {
      content: `${tunnel.id}.cfargotunnel.com`,
      id: "dns-adopted",
      name: hostname,
      proxied: true,
      type: "CNAME",
    });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, hostname, tunnel_name, status, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?)`,
    ).bind(installation.installation.id, hostname, tunnelName, now, now).run();

    const response = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(response.status).toBe(200);
    expect(cloudflare.calls.some((entry) => entry.method === "POST")).toBe(false);
    const row = await env.DB.prepare(
      "SELECT tunnel_id, dns_record_id, status FROM installation_endpoints WHERE installation_id = ?",
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(row).toEqual({ dns_record_id: "dns-adopted", status: "ready", tunnel_id: tunnel.id });
  });

  it("serializes concurrent provisioning with a D1 lease", async () => {
    const cloudflare = new FakeCloudflare();
    const gate = cloudflare.pauseNext("list_tunnels");
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-concurrency@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-concurrency");

    const firstPromise = call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    await gate.entered;
    const second = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(second.status).toBe(409);
    expect(second.headers.get("retry-after")).toBe("2");
    await expect(second.json()).resolves.toEqual({ error: "endpoint_busy" });
    gate.release();
    const first = await firstPromise;
    expect(first.status).toBe(200);
    expect(cloudflare.tunnels.size).toBe(1);
    expect(cloudflare.dns.size).toBe(1);
  });

  it("never rolls back resources after an expired lease is taken over", async () => {
    const cloudflare = new FakeCloudflare();
    const gate = cloudflare.pauseNext("get_token");
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-takeover@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-takeover");

    const staleRequest = call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    await gate.entered;
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET lease_expires_at = ?
        WHERE installation_id = ?`,
    ).bind(Date.now() - 1, installation.installation.id).run();

    const successor = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(successor.status).toBe(200);
    gate.release();
    expect((await staleRequest).status).toBe(502);

    const row = await env.DB.prepare(
      `SELECT generation, lease_owner, status, tunnel_id, dns_record_id
         FROM installation_endpoints WHERE installation_id = ?`,
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      generation: number;
      lease_owner: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(row).toMatchObject({
      dns_record_id: expect.any(String),
      generation: 2,
      lease_owner: null,
      status: "ready",
      tunnel_id: expect.any(String),
    });
    expect(cloudflare.tunnels.size).toBe(1);
    expect(cloudflare.dns.size).toBe(1);
    expect(cloudflare.calls.some((entry) => entry.method === "DELETE")).toBe(false);
  });

  it("retains and adopts a DNS create that committed before its response failed", async () => {
    const cloudflare = new FakeCloudflare();
    cloudflare.failuresAfterApply.add("create_dns");
    cloudflare.failures.add("get_token");
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-ambiguous-create@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-ambiguous-create");

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const response = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(response.status).toBe(502);
    expect(cloudflare.tunnels.size).toBe(1);
    expect(cloudflare.dns.size).toBe(1);
    expect(cloudflare.calls.filter((entry) => (
      entry.method === "POST" && new URL(entry.url).pathname.endsWith("/dns_records")
    ))).toHaveLength(1);
    const row = await env.DB.prepare(
      "SELECT dns_record_id, tunnel_id, status FROM installation_endpoints WHERE installation_id = ?",
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(row).toMatchObject({
      dns_record_id: expect.any(String),
      status: "error",
      tunnel_id: expect.any(String),
    });

    cloudflare.failures.clear();
    cloudflare.failuresAfterApply.clear();
    const retried = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(retried.status).toBe(200);
    expect(cloudflare.tunnels.size).toBe(1);
    expect(cloudflare.dns.size).toBe(1);
    expect(cloudflare.calls.filter((entry) => (
      entry.method === "POST" && new URL(entry.url).pathname.endsWith("/dns_records")
    ))).toHaveLength(1);
    vi.restoreAllMocks();
  });

  it("adopts a DNS update that committed before its response failed", async () => {
    const cloudflare = new FakeCloudflare();
    cloudflare.failuresAfterApply.add("update_dns");
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-ambiguous-update@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-ambiguous-update");
    const hostname = `c-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.${HOST_SUFFIX}`;
    const tunnel: FakeTunnel = {
      id: "30000000-0000-4000-8000-000000000001",
      name: "omb-c-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };
    cloudflare.tunnels.set(tunnel.name, tunnel);
    cloudflare.dns.set(hostname, {
      content: "old-target.example.test",
      id: "dns-ambiguous-update",
      name: hostname,
      proxied: false,
      type: "CNAME",
    });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, hostname, tunnel_name, tunnel_id, dns_record_id,
         status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).bind(
      installation.installation.id,
      hostname,
      tunnel.name,
      tunnel.id,
      "dns-ambiguous-update",
      now,
      now,
    ).run();

    const response = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(response.status).toBe(200);
    expect(cloudflare.dns.get(hostname)).toMatchObject({
      content: `${tunnel.id}.cfargotunnel.com`,
      id: "dns-ambiguous-update",
      proxied: true,
    });
  });

  it("rolls back resources created by a failed attempt and redacts provider details", async () => {
    const cloudflare = new FakeCloudflare();
    cloudflare.failures.add("get_token");
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-rollback@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-rollback");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const failed = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(failed.status).toBe(502);
    await expect(failed.json()).resolves.toEqual({ error: "endpoint_unavailable" });
    expect(cloudflare.tunnels.size).toBe(0);
    expect(cloudflare.dns.size).toBe(0);
    const failedRow = await env.DB.prepare(
      `SELECT tunnel_id, dns_record_id, status, last_error_code
         FROM installation_endpoints WHERE installation_id = ?`,
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      last_error_code: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(failedRow).toEqual({
      dns_record_id: null,
      last_error_code: "cf_api_10000",
      status: "error",
      tunnel_id: null,
    });
    const logText = logged.mock.calls.flat().join(" ");
    expect(logText).toContain("cf_api_10000");
    expect(logText).not.toContain(CONNECTOR_TOKEN);
    expect(logText).not.toContain(env.CLOUDFLARE_API_TOKEN);
    expect(logText).not.toContain("managed-rollback@example.com");
    logged.mockRestore();

    cloudflare.failures.clear();
    const retried = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(retried.status).toBe(200);
  });

  it("preserves partial cleanup state for an idempotent DELETE retry", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-delete@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-delete");
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);

    cloudflare.failures.add("delete_tunnel");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const failed = await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: installation.credential,
    });
    expect(failed.status).toBe(503);
    await expect(failed.json()).resolves.toEqual({ error: "endpoint_cleanup_pending" });
    const partial = await env.DB.prepare(
      `SELECT dns_record_id, tunnel_id, status, last_error_code
         FROM installation_endpoints WHERE installation_id = ?`,
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      last_error_code: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(partial).toMatchObject({
      dns_record_id: null,
      last_error_code: "cf_api_10000",
      status: "deleting",
      tunnel_id: expect.any(String),
    });

    cloudflare.failures.clear();
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: installation.credential,
    })).status).toBe(204);
    const callsBeforeIdempotentDelete = cloudflare.calls.length;
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: installation.credential,
    })).status).toBe(204);
    expect(cloudflare.calls.length).toBe(callsBeforeIdempotentDelete);
    await expect((await call(worker, "/v1/installations/self/endpoint", {
      token: installation.credential,
    })).json()).resolves.toEqual({ endpoint: null });
    vi.restoreAllMocks();
  });

  it("gives an endpoint its owner released back behind the same hostname", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-release@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-release");
    const endpoint = () => call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    const first = await endpoint();
    expect(first.status).toBe(200);
    const firstPayload = await first.json<{ endpoint: { hostname: string; url: string } }>();
    const firstTunnel = [...cloudflare.tunnels.values()][0];
    if (!firstTunnel) throw new Error("fake tunnel missing");

    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: installation.credential,
    })).status).toBe(204);
    expect(cloudflare.tunnels.size).toBe(0);
    expect(cloudflare.dns.size).toBe(0);
    await expect((await call(worker, "/v1/installations/self/endpoint", {
      token: installation.credential,
    })).json()).resolves.toEqual({ endpoint: null });

    const again = await endpoint();
    expect(again.status).toBe(200);
    const againPayload = await again.json<{ connectorToken: string; endpoint: { url: string } }>();
    expect(againPayload.endpoint.url).toBe(firstPayload.endpoint.url);
    expect(againPayload.connectorToken).toBe(CONNECTOR_TOKEN);
    const secondTunnel = [...cloudflare.tunnels.values()][0];
    expect(secondTunnel?.id).toBeDefined();
    expect(secondTunnel?.id).not.toBe(firstTunnel.id);
    expect(cloudflare.dns.get(firstPayload.endpoint.hostname)).toMatchObject({
      content: `${secondTunnel?.id}.cfargotunnel.com`,
    });
  });

  it("refuses an endpoint while its owner's give-back is pending, until a DELETE finishes it", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-release-pending@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-release-pending");
    const endpoint = (method: "DELETE" | "POST") => call(worker, "/v1/installations/self/endpoint", {
      method,
      token: installation.credential,
    });
    const first = await endpoint("POST");
    expect(first.status).toBe(200);
    const firstPayload = await first.json<{ endpoint: { url: string } }>();

    cloudflare.failures.add("delete_tunnel");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pending = await endpoint("DELETE");
    expect(pending.status).toBe(503);
    await expect(pending.json()).resolves.toEqual({ error: "endpoint_cleanup_pending" });

    cloudflare.failures.clear();
    const refused = await endpoint("POST");
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toEqual({ error: "endpoint_busy" });

    expect((await endpoint("DELETE")).status).toBe(204);
    const again = await endpoint("POST");
    expect(again.status).toBe(200);
    await expect(again.json<{ endpoint: { url: string } }>()).resolves.toMatchObject({
      endpoint: { url: firstPayload.endpoint.url },
    });
    vi.restoreAllMocks();
  });

  it("retains metadata and refuses to delete a repurposed DNS record", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-repurposed-dns@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-repurposed-dns");
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);

    const [hostname, record] = [...cloudflare.dns.entries()][0] ?? [];
    if (!hostname || !record) throw new Error("fake DNS record missing");
    cloudflare.dns.set(hostname, {
      ...record,
      content: "203.0.113.50",
      name: "repurposed.openmausbot.test",
      proxied: false,
      type: "A",
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: installation.credential,
    });
    expect(response.status).toBe(503);
    expect(cloudflare.calls.some((entry) => entry.method === "DELETE")).toBe(false);
    expect(cloudflare.dns.get(hostname)).toMatchObject({
      content: "203.0.113.50",
      name: "repurposed.openmausbot.test",
      type: "A",
    });
    const retained = await env.DB.prepare(
      `SELECT dns_record_id, tunnel_id, status, last_error_code
         FROM installation_endpoints WHERE installation_id = ?`,
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      last_error_code: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(retained).toMatchObject({
      dns_record_id: record.id,
      last_error_code: "dns_record_identity_conflict",
      status: "deleting",
      tunnel_id: expect.any(String),
    });
    vi.restoreAllMocks();
  });

  it("retains metadata and refuses to delete a repurposed tunnel", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-repurposed-tunnel@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-repurposed-tunnel");
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);

    const [stableName, tunnel] = [...cloudflare.tunnels.entries()][0] ?? [];
    if (!stableName || !tunnel) throw new Error("fake tunnel missing");
    tunnel.name = "repurposed-tunnel";
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: installation.credential,
    });
    expect(response.status).toBe(503);
    expect(cloudflare.calls.some((entry) => entry.method === "DELETE")).toBe(false);
    expect(cloudflare.tunnels.get(stableName)).toMatchObject({
      id: tunnel.id,
      name: "repurposed-tunnel",
    });
    expect(cloudflare.dns.size).toBe(1);
    const retained = await env.DB.prepare(
      `SELECT dns_record_id, tunnel_id, status, last_error_code
         FROM installation_endpoints WHERE installation_id = ?`,
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      last_error_code: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(retained).toMatchObject({
      dns_record_id: expect.any(String),
      last_error_code: "tunnel_identity_conflict",
      status: "deleting",
      tunnel_id: tunnel.id,
    });
    vi.restoreAllMocks();
  });

  it("revokes credentials before cloud cleanup and lets the scheduled sweep retry retained state", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-revoke@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-revoke");
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(200);

    cloudflare.failures.add("delete_dns");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const revoked = await call(worker, `/v1/installations/${installation.installation.id}`, {
      method: "DELETE",
      token: owner.token,
    });
    expect(revoked.status).toBe(204);
    expect((await call(worker, "/v1/installations/self", { token: installation.credential })).status).toBe(401);
    const retained = await env.DB.prepare(
      "SELECT dns_record_id, status FROM installation_endpoints WHERE installation_id = ?",
    ).bind(installation.installation.id).first<{ dns_record_id: string | null; status: string }>();
    expect(retained).toMatchObject({ dns_record_id: expect.any(String), status: "deleting" });

    cloudflare.failures.clear();
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET last_cleanup_attempt_at = ?
        WHERE installation_id = ?`,
    ).bind(Date.now() - 6 * 60 * 1_000, installation.installation.id).run();
    await runScheduledCleanup(worker);
    const cleaned = await env.DB.prepare(
      "SELECT dns_record_id, tunnel_id, status FROM installation_endpoints WHERE installation_id = ?",
    ).bind(installation.installation.id).first<{
      dns_record_id: string | null;
      status: string;
      tunnel_id: string | null;
    }>();
    expect(cleaned).toEqual({ dns_record_id: null, status: "deleted", tunnel_id: null });
    vi.restoreAllMocks();
  });

  it("bounds each scheduled cleanup sweep by the configured row limit", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const now = Date.now();
    await env.DB.batch(Array.from({ length: 25 }, (_, index) => {
      const opaque = index.toString(16).padStart(32, "0");
      const hostname = `c-${opaque}.${HOST_SUFFIX}`;
      const tunnelName = `omb-c-${opaque}`;
      const tunnelId = `10000000-0000-4000-8000-${(index + 1).toString(16).padStart(12, "0")}`;
      cloudflare.tunnels.set(tunnelName, { id: tunnelId, name: tunnelName });
      cloudflare.dns.set(hostname, {
        content: `${tunnelId}.cfargotunnel.com`,
        id: `dns-budget-${index}`,
        name: hostname,
        proxied: true,
        type: "CNAME",
      });
      return env.DB.prepare(
        `INSERT INTO installation_endpoints
          (installation_id, hostname, tunnel_name, status, delete_requested_at, created_at, updated_at)
         VALUES (?, ?, ?, 'deleting', ?, ?, ?)`,
      ).bind(
        `orphan-${index}`,
        hostname,
        tunnelName,
        now - index,
        now,
        now - index,
      );
    }));
    const counts = async () => (await env.DB.prepare(
      "SELECT status, COUNT(*) AS count FROM installation_endpoints GROUP BY status ORDER BY status",
    ).all<{ count: number; status: string }>()).results;

    // Workers Free deployments set OMB_CLEANUP_SWEEP_LIMIT=4: forty cleanup
    // calls plus the two capacity reads stay under 50 subrequests.
    await runScheduledCleanup(worker, { OMB_CLEANUP_SWEEP_LIMIT: "4" });
    expect(await counts()).toEqual([
      { count: 4, status: "deleted" },
      { count: 21, status: "deleting" },
    ]);
    expect(cleanupCalls(cloudflare)).toHaveLength(40);
    expect(cloudflare.calls.filter(isCapacityRead)).toHaveLength(2);

    // Workers Paid (the code default of 20): twenty rows at ten calls each is
    // about 200 of the token's 1,200 requests per five minutes.
    cloudflare.calls.length = 0;
    await runScheduledCleanup(worker, { OMB_CLEANUP_SWEEP_LIMIT: "20" });
    expect(await counts()).toEqual([
      { count: 24, status: "deleted" },
      { count: 1, status: "deleting" },
    ]);
    expect(cleanupCalls(cloudflare)).toHaveLength(200);
    expect(cloudflare.calls.filter(isCapacityRead)).toHaveLength(2);
  });

  it("backs off scheduled cleanup retries and flags old rows for operator attention", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, hostname, tunnel_name, status, cleanup_attempts,
         last_cleanup_attempt_at, delete_requested_at, last_error_code, created_at, updated_at)
       VALUES (?, ?, ?, 'deleting', 2, ?, ?, 'dns_record_identity_conflict', ?, ?)`,
    ).bind(
      "orphan-backoff",
      `c-${"a".repeat(32)}.${HOST_SUFFIX}`,
      `omb-c-${"a".repeat(32)}`,
      now - 14 * 60 * 1_000,
      now - 25 * 60 * 60 * 1_000,
      now - 25 * 60 * 60 * 1_000,
      now - 14 * 60 * 1_000,
    ).run();
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);
    expect(cleanupCalls(cloudflare)).toHaveLength(0);
    expect(logged).not.toHaveBeenCalled();

    await env.DB.prepare(
      "UPDATE installation_endpoints SET last_cleanup_attempt_at = ? WHERE installation_id = ?",
    ).bind(now - 16 * 60 * 1_000, "orphan-backoff").run();
    await runScheduledCleanup(worker);

    expect(cleanupCalls(cloudflare)).toHaveLength(2);
    const row = await env.DB.prepare(
      "SELECT status, cleanup_attempts FROM installation_endpoints WHERE installation_id = ?",
    ).bind("orphan-backoff").first<{ cleanup_attempts: number; status: string }>();
    expect(row).toEqual({ cleanup_attempts: 3, status: "deleted" });
    const attentionLog = logged.mock.calls
      .flat()
      .find((entry) => typeof entry === "string" && entry.includes("requires operator attention"));
    expect(attentionLog).toBeTruthy();
    expect(JSON.parse(attentionLog ?? "{}")).toMatchObject({
      message: "managed endpoint cleanup requires operator attention",
      staleCandidateCount: 1,
      maxCleanupAttempts: 2,
      errorCodes: ["dns_record_identity_conflict"],
    });
    logged.mockRestore();
  });

  it("enforces endpoint action limits and the global body bound before Cloudflare calls", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "managed-limits@example.com");
    const installation = await createInstallation(worker, owner.token, "managed-limits");
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO installation_action_rate_limits
        (installation_id, action, window_started_at, attempts, updated_at)
       VALUES (?, 'reconcile_endpoint', ?, 20, ?)`,
    ).bind(installation.installation.id, now, now).run();

    const limited = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    });
    expect(limited.status).toBe(429);
    expect(cloudflare.calls).toHaveLength(0);

    const oversized = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      rawBody: "x".repeat(17 * 1024),
      token: installation.credential,
    });
    expect(oversized.status).toBe(413);
    await expect(oversized.json()).resolves.toEqual({ error: "request_too_large" });
    expect(cloudflare.calls).toHaveLength(0);
  });

  it("rejects invalid Cloudflare secret configuration without exposing it", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const invalidEnv: Env = { ...env, CLOUDFLARE_API_TOKEN: "too-short" };
    const request = new Request(`${BASE_URL}/healthz`);
    const ctx = createExecutionContext();
    const response = await worker.fetch(request, invalidEnv, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":"misconfigured"}');
    expect(cloudflare.calls).toHaveLength(0);
  });
});

const DAY_MS = 24 * 60 * 60 * 1_000;
const iso = (ms: number) => new Date(ms).toISOString();

interface EndpointState {
  dns_record_id: string | null;
  hostname: string;
  provider_account: string;
  last_error_code: string | null;
  reclaim_requested_at: number | null;
  status: string;
  tunnel_id: string | null;
  tunnel_name: string;
}

async function endpointState(installationId: string): Promise<EndpointState> {
  const row = await env.DB.prepare(
    `SELECT status, tunnel_id, tunnel_name, hostname, provider_account, dns_record_id,
            reclaim_requested_at, last_error_code
       FROM installation_endpoints WHERE installation_id = ?`,
  ).bind(installationId).first<EndpointState>();
  if (!row) throw new Error("endpoint row missing");
  return row;
}

async function provisioned(
  worker: TestWorker,
  cloudflare: FakeCloudflare,
  accountToken: string,
  clientInstanceId: string,
) {
  const installation = await createInstallation(worker, accountToken, clientInstanceId);
  const response = await call(worker, "/v1/installations/self/endpoint", {
    method: "POST",
    token: installation.credential,
  });
  expect(response.status).toBe(200);
  const payload = await response.json<{ endpoint: { url: string } }>();
  const id = installation.installation.id;
  const state = await endpointState(id);
  const tunnel = cloudflare.tunnels.get(state.tunnel_name);
  if (!tunnel) throw new Error("fake tunnel missing");
  return { credential: installation.credential, id, state, tunnel, url: payload.endpoint.url };
}

/** Make an installation and its endpoint look untouched for `ageMs`. */
async function quiet(installationId: string, ageMs: number): Promise<void> {
  const at = Date.now() - ageMs;
  await env.DB.batch([
    env.DB.prepare("UPDATE installations SET created_at = ?, last_seen_at = ? WHERE id = ?")
      .bind(at, at, installationId),
    env.DB.prepare(
      `UPDATE installation_endpoints
          SET created_at = ?, updated_at = ?, last_reconciled_at = ?
        WHERE installation_id = ?`,
    ).bind(at, at, at, installationId),
  ]);
}

function neverRan(tunnel: FakeTunnel, createdDaysAgo: number): void {
  Object.assign(tunnel, {
    conns_active_at: null,
    conns_inactive_at: null,
    created_at: iso(Date.now() - createdDaysAgo * DAY_MS),
    status: "inactive",
  });
}

function offlineFor(tunnel: FakeTunnel, days: number): void {
  Object.assign(tunnel, {
    conns_active_at: null,
    conns_inactive_at: iso(Date.now() - days * DAY_MS),
    created_at: iso(Date.now() - 90 * DAY_MS),
    status: "down",
  });
}

function connected(tunnel: FakeTunnel, status = "healthy"): void {
  Object.assign(tunnel, {
    conns_active_at: iso(Date.now() - 60 * DAY_MS),
    conns_inactive_at: null,
    created_at: iso(Date.now() - 90 * DAY_MS),
    status,
  });
}

function deleteURLs(cloudflare: FakeCloudflare): string[] {
  return cloudflare.calls.filter((entry) => entry.method === "DELETE").map((entry) => entry.url);
}

function loggedJSON(spy: { mock: { calls: unknown[][] } }, message: string): Array<Record<string, unknown>> {
  return spy.mock.calls
    .flat()
    .filter((entry): entry is string => typeof entry === "string" && entry.includes(message))
    .map((entry) => JSON.parse(entry) as Record<string, unknown>)
    .filter((entry) => entry.message === message);
}

describe("idle tunnel reclaim", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reclaims idle tunnels through verified cleanup and leaves live or recently seen ones alone", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-owner@example.com");
    const neverConnected = await provisioned(worker, cloudflare, owner.token, "reclaim-never");
    const offline = await provisioned(worker, cloudflare, owner.token, "reclaim-offline");
    const healthy = await provisioned(worker, cloudflare, owner.token, "reclaim-healthy");
    const degraded = await provisioned(worker, cloudflare, owner.token, "reclaim-degraded");
    const recentlyDown = await provisioned(worker, cloudflare, owner.token, "reclaim-recent-down");
    const recentlySeen = await provisioned(worker, cloudflare, owner.token, "reclaim-recent-seen");
    const recentlyReconciled = await provisioned(worker, cloudflare, owner.token, "reclaim-recent-reconcile");
    const mismatched = await provisioned(worker, cloudflare, owner.token, "reclaim-mismatch");
    const all = [
      neverConnected, offline, healthy, degraded, recentlyDown, recentlySeen, recentlyReconciled, mismatched,
    ];
    for (const each of all) await quiet(each.id, 30 * DAY_MS);
    neverRan(neverConnected.tunnel, 8);
    offlineFor(offline.tunnel, 22);
    connected(healthy.tunnel);
    connected(degraded.tunnel, "degraded");
    offlineFor(recentlyDown.tunnel, 2);
    neverRan(recentlySeen.tunnel, 30);
    neverRan(recentlyReconciled.tunnel, 30);
    neverRan(mismatched.tunnel, 30);
    // The stored ID no longer names the listed tunnel: ownership is unproven.
    await env.DB.prepare("UPDATE installation_endpoints SET tunnel_id = ? WHERE installation_id = ?")
      .bind("70000000-0000-4000-8000-000000000001", mismatched.id).run();
    await env.DB.prepare("UPDATE installations SET last_seen_at = ? WHERE id = ?")
      .bind(Date.now() - 60 * 60 * 1_000, recentlySeen.id).run();
    await env.DB.prepare("UPDATE installation_endpoints SET updated_at = ? WHERE installation_id = ?")
      .bind(Date.now() - DAY_MS, recentlyReconciled.id).run();
    cloudflare.calls.length = 0;
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);

    // The deployed policy, pinned here so retuning wrangler.jsonc cannot change
    // which of these endpoints count as idle.
    await runScheduledCleanup(worker, { OMB_TUNNEL_OFFLINE_RECLAIM_DAYS: "3" });

    for (const reclaimed of [neverConnected, offline]) {
      expect(await endpointState(reclaimed.id)).toMatchObject({
        dns_record_id: null,
        status: "deleted",
        tunnel_id: null,
      });
      expect(cloudflare.tunnels.has(reclaimed.state.tunnel_name)).toBe(false);
      expect(cloudflare.dns.has(reclaimed.state.hostname)).toBe(false);
    }
    const deletes = deleteURLs(cloudflare);
    expect(deletes).toHaveLength(4);
    for (const kept of [healthy, degraded, recentlyDown, recentlySeen, recentlyReconciled, mismatched]) {
      expect(await endpointState(kept.id)).toMatchObject({ reclaim_requested_at: null, status: "ready" });
      expect(cloudflare.tunnels.has(kept.state.tunnel_name)).toBe(true);
      expect(cloudflare.dns.has(kept.state.hostname)).toBe(true);
      expect(deletes.some((url) => url.includes(kept.tunnel.id))).toBe(false);
      expect(deletes.some((url) => url.includes(kept.state.dns_record_id ?? "missing"))).toBe(false);
    }
    const [scan] = loggedJSON(logged, "managed endpoint tunnel scan");
    expect(scan).toMatchObject({
      eligible: 2,
      idle: { never_connected: 4, offline: 1 },
      managed: 8,
      marked: 2,
      reclaimMode: "on",
      unmatched: 0,
    });
    expect(loggedJSON(logged, "managed endpoint cleanup sweep")[0]).toMatchObject({ deleted: 2 });
    logged.mockRestore();

    await expect((await call(worker, "/v1/installations/self/endpoint", {
      token: neverConnected.credential,
    })).json()).resolves.toEqual({ endpoint: null });
    const returned = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: neverConnected.credential,
    });
    expect(returned.status).toBe(200);
    const payload = await returned.json<{ connectorToken: string; endpoint: { url: string } }>();
    expect(payload.endpoint.url).toBe(neverConnected.url);
    expect(payload.connectorToken).toBe(CONNECTOR_TOKEN);
    const recreated = cloudflare.tunnels.get(neverConnected.state.tunnel_name);
    expect(recreated?.id).toBeDefined();
    expect(recreated?.id).not.toBe(neverConnected.tunnel.id);
    expect(await endpointState(neverConnected.id)).toMatchObject({
      reclaim_requested_at: null,
      status: "ready",
      tunnel_id: recreated?.id,
    });
  });

  it("reclaims the tunnel a stopped provisioning request left, never one still held or recent", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-provisioning@example.com");
    const now = Date.now();
    const longAgo = now - 30 * DAY_MS;
    const leftBehind = async (clientInstanceId: string, opaque: string, leaseExpiresAt: number, updatedAt: number) => {
      const installation = await createInstallation(worker, owner.token, clientInstanceId);
      const tunnel: FakeTunnel = { id: `${opaque.slice(0, 8)}-0000-4000-8000-${opaque.slice(-12)}`, name: `omb-c-${opaque}` };
      neverRan(tunnel, 30);
      cloudflare.tunnels.set(tunnel.name, tunnel);
      await env.DB.batch([
        env.DB.prepare("UPDATE installations SET created_at = ?, last_seen_at = ? WHERE id = ?")
          .bind(longAgo, longAgo, installation.installation.id),
        env.DB.prepare(
          `INSERT INTO installation_endpoints
            (installation_id, hostname, tunnel_name, tunnel_id, status, generation, lease_owner,
             lease_expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'provisioning', 1, 'stopped-request', ?, ?, ?)`,
        ).bind(installation.installation.id, `c-${opaque}.${HOST_SUFFIX}`, tunnel.name, tunnel.id, leaseExpiresAt, longAgo, updatedAt),
      ]);
      return { id: installation.installation.id, tunnel };
    };
    // Its request died 30 days ago, between creating the tunnel and the record.
    const stopped = await leftBehind("reclaim-provisioning-stopped", "c1".repeat(16), longAgo + 60_000, longAgo);
    // A lease still held, however old the row looks.
    const held = await leftBehind("reclaim-provisioning-held", "c2".repeat(16), now + 60_000, longAgo);
    // A request that stopped an hour ago: within the quiet period.
    const recent = await leftBehind("reclaim-provisioning-recent", "c3".repeat(16), now - 59 * 60_000, now - 60 * 60_000);
    cloudflare.calls.length = 0;
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker, { OMB_TUNNEL_OFFLINE_RECLAIM_DAYS: "3" });

    expect(await endpointState(stopped.id)).toMatchObject({ dns_record_id: null, status: "deleted", tunnel_id: null });
    expect(cloudflare.tunnels.has(stopped.tunnel.name)).toBe(false);
    expect(deleteURLs(cloudflare)).toEqual([expect.stringContaining(stopped.tunnel.id)]);
    for (const kept of [held, recent]) {
      expect(await endpointState(kept.id)).toMatchObject({
        reclaim_requested_at: null,
        status: "provisioning",
        tunnel_id: kept.tunnel.id,
      });
      expect(cloudflare.tunnels.has(kept.tunnel.name)).toBe(true);
    }
    expect(loggedJSON(logged, "managed endpoint tunnel scan")[0]).toMatchObject({
      eligible: 1,
      idle: { never_connected: 3, offline: 0 },
      marked: 1,
    });
    logged.mockRestore();
  });

  it("only logs candidates in observe mode and bounds marks per run", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-observe@example.com");
    const idle = await provisioned(worker, cloudflare, owner.token, "reclaim-observe");
    await quiet(idle.id, 30 * DAY_MS);
    neverRan(idle.tunnel, 30);
    cloudflare.calls.length = 0;
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker, { OMB_TUNNEL_RECLAIM: "observe" });

    expect(await endpointState(idle.id)).toMatchObject({ reclaim_requested_at: null, status: "ready" });
    expect(deleteURLs(cloudflare)).toHaveLength(0);
    expect(loggedJSON(logged, "managed endpoint tunnel scan")[0]).toMatchObject({
      eligible: 1,
      idle: { never_connected: 1, offline: 0 },
      marked: 0,
      reclaimMode: "observe",
    });
    logged.mockRestore();
  });

  it("never touches tunnels it cannot tie to an endpoint row", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const stale = iso(Date.now() - 90 * DAY_MS);
    cloudflare.tunnels.set("omb-c-ffffffffffffffffffffffffffffffff", {
      created_at: stale,
      id: "40000000-0000-4000-8000-000000000001",
      name: "omb-c-ffffffffffffffffffffffffffffffff",
      status: "inactive",
    });
    cloudflare.tunnels.set("another-service", {
      configSrc: "local",
      conns_inactive_at: stale,
      created_at: stale,
      id: "40000000-0000-4000-8000-000000000002",
      name: "another-service",
      status: "down",
    });
    // Over one scan page of unrelated tunnels: the cursor walks and wraps.
    for (let index = 0; index < 130; index += 1) {
      const name = `team-tunnel-${index}`;
      cloudflare.tunnels.set(name, {
        id: `50000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`,
        name,
        status: "healthy",
      });
    }
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);
    const page = async () => (await env.DB.prepare(
      "SELECT scan_page, tunnel_count FROM managed_endpoint_account_capacity WHERE provider_account = ?",
    ).bind(PRIMARY_ACCOUNT).first<{ scan_page: number; tunnel_count: number }>());
    expect(await page()).toEqual({ scan_page: 2, tunnel_count: 132 });
    await runScheduledCleanup(worker);
    expect(await page()).toEqual({ scan_page: 1, tunnel_count: 132 });

    expect(deleteURLs(cloudflare)).toHaveLength(0);
    expect(cloudflare.tunnels.size).toBe(132);
    const scans = loggedJSON(logged, "managed endpoint tunnel scan");
    expect(scans.map((scan) => [scan.page, scan.returned, scan.managed, scan.unmatched])).toEqual([
      [1, 100, 1, 1],
      [2, 32, 0, 0],
    ]);
    logged.mockRestore();
  });

  it("never deletes a row its owner took back after the sweep chose it", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-race@example.com");
    const taken = await provisioned(worker, cloudflare, owner.token, "reclaim-race");
    await quiet(taken.id, 30 * DAY_MS);
    const markedAt = Date.now() - 60_000;
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET status = 'deleting', reclaim_requested_at = ?, delete_requested_at = ?
        WHERE installation_id = ?`,
    ).bind(markedAt, markedAt, taken.id).run();
    // The sweep has chosen the row. Before it claims it, the owner's app
    // provisions again and takes the row back.
    const back = await call(worker, "/v1/installations/self/endpoint", { method: "POST", token: taken.credential });
    expect(back.status).toBe(200);
    expect(await endpointState(taken.id)).toMatchObject({ status: "ready" });
    cloudflare.calls.length = 0;

    const outcome = await cleanupEndpointRow(env, readConfig(env), taken.id, cloudflare.fetch, "race-test", true);

    expect(outcome.result).toBe("skipped");
    expect(await endpointState(taken.id)).toMatchObject({ status: "ready" });
    expect(cloudflare.calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
  });

  it("cancels a pending reclaim when the tunnel reconnects or the installation checks in", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-cancel@example.com");
    const reconnected = await provisioned(worker, cloudflare, owner.token, "reclaim-reconnected");
    const checkedIn = await provisioned(worker, cloudflare, owner.token, "reclaim-checked-in");
    const revoked = await provisioned(worker, cloudflare, owner.token, "reclaim-revoked");
    for (const each of [reconnected, checkedIn, revoked]) await quiet(each.id, 30 * DAY_MS);
    const markedAt = Date.now() - 60_000;
    for (const each of [reconnected, checkedIn, revoked]) {
      await env.DB.prepare(
        `UPDATE installation_endpoints
            SET status = 'deleting', reclaim_requested_at = ?, delete_requested_at = ?
          WHERE installation_id = ?`,
      ).bind(markedAt, markedAt, each.id).run();
    }
    connected(reconnected.tunnel);
    neverRan(checkedIn.tunnel, 30);
    await env.DB.prepare("UPDATE installations SET last_seen_at = ? WHERE id = ?")
      .bind(Date.now(), checkedIn.id).run();
    connected(revoked.tunnel);
    await env.DB.prepare("UPDATE installations SET revoked_at = ? WHERE id = ?")
      .bind(Date.now(), revoked.id).run();
    cloudflare.calls.length = 0;
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);

    for (const kept of [reconnected, checkedIn]) {
      expect(await endpointState(kept.id)).toMatchObject({
        dns_record_id: kept.state.dns_record_id,
        reclaim_requested_at: null,
        status: "ready",
        tunnel_id: kept.tunnel.id,
      });
      expect(cloudflare.tunnels.has(kept.state.tunnel_name)).toBe(true);
      expect(cloudflare.dns.has(kept.state.hostname)).toBe(true);
    }
    expect(deleteURLs(cloudflare).some((url) => (
      url.includes(reconnected.tunnel.id) || url.includes(checkedIn.tunnel.id)
    ))).toBe(false);
    expect(await endpointState(revoked.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(cloudflare.tunnels.has(revoked.state.tunnel_name)).toBe(false);
    vi.restoreAllMocks();
  });

  it("stops a reclaim that is already underway when the tunnel reconnects mid-cleanup", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-midway@example.com");
    const midway = await provisioned(worker, cloudflare, owner.token, "reclaim-midway");
    await quiet(midway.id, 30 * DAY_MS);
    neverRan(midway.tunnel, 30);
    // The connector comes back between the DNS delete and the tunnel delete.
    cloudflare.afterHooks.set("delete_dns", () => connected(midway.tunnel));
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);

    expect(cloudflare.tunnels.get(midway.state.tunnel_name)?.id).toBe(midway.tunnel.id);
    expect(deleteURLs(cloudflare).some((url) => url.includes(midway.tunnel.id))).toBe(false);
    expect(await endpointState(midway.id)).toMatchObject({
      dns_record_id: null,
      last_error_code: "reclaim_cancelled",
      reclaim_requested_at: null,
      status: "error",
      tunnel_id: midway.tunnel.id,
    });

    cloudflare.afterHooks.clear();
    const tunnelCreates = () => cloudflare.calls.filter((entry) => (
      entry.method === "POST" && new URL(entry.url).pathname.endsWith("/cfd_tunnel")
    )).length;
    const createsBefore = tunnelCreates();
    const repaired = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: midway.credential,
    });
    expect(repaired.status).toBe(200);
    expect(tunnelCreates()).toBe(createsBefore);
    expect(cloudflare.dns.get(midway.state.hostname)?.content).toBe(`${midway.tunnel.id}.cfargotunnel.com`);
    vi.restoreAllMocks();
  });

  it("lets a returning installation take back a pending reclaim but not an owner deletion", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-return@example.com");
    const reclaimed = await provisioned(worker, cloudflare, owner.token, "reclaim-return");
    const ownerDeleting = await provisioned(worker, cloudflare, owner.token, "owner-deleting");
    const now = Date.now();
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET status = 'deleting', reclaim_requested_at = ?, delete_requested_at = ?
        WHERE installation_id = ?`,
    ).bind(now, now, reclaimed.id).run();
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET status = 'deleting', delete_requested_at = ?
        WHERE installation_id = ?`,
    ).bind(now, ownerDeleting.id).run();
    cloudflare.calls.length = 0;

    const back = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: reclaimed.credential,
    });
    expect(back.status).toBe(200);
    await expect(back.json()).resolves.toMatchObject({ endpoint: { url: reclaimed.url } });
    expect(await endpointState(reclaimed.id)).toMatchObject({
      reclaim_requested_at: null,
      status: "ready",
      tunnel_id: reclaimed.tunnel.id,
    });
    expect(cloudflare.calls.some((entry) => entry.method === "POST" || entry.method === "DELETE")).toBe(false);

    const blocked = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: ownerDeleting.credential,
    });
    expect(blocked.status).toBe(409);
    expect(await endpointState(ownerDeleting.id)).toMatchObject({ status: "deleting" });
  });

  it("lets the owner delete an endpoint that has a pending reclaim, even if it reconnected", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-owner-delete@example.com");
    const endpoint = await provisioned(worker, cloudflare, owner.token, "reclaim-owner-delete");
    await quiet(endpoint.id, 30 * DAY_MS);
    const markedAt = Date.now() - 60_000;
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET status = 'deleting', reclaim_requested_at = ?, delete_requested_at = ?
        WHERE installation_id = ?`,
    ).bind(markedAt, markedAt, endpoint.id).run();
    connected(endpoint.tunnel);

    const deleted = await call(worker, "/v1/installations/self/endpoint", {
      method: "DELETE",
      token: endpoint.credential,
    });
    expect(deleted.status).toBe(204);
    expect(await endpointState(endpoint.id)).toMatchObject({
      dns_record_id: null,
      reclaim_requested_at: null,
      status: "deleted",
      tunnel_id: null,
    });
    expect(cloudflare.tunnels.has(endpoint.state.tunnel_name)).toBe(false);
  });

  it("stops starting cleanup rows once Cloudflare rate-limits the token", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const now = Date.now();
    await env.DB.batch(Array.from({ length: 12 }, (_, index) => {
      const opaque = (index + 0x100).toString(16).padStart(32, "0");
      return env.DB.prepare(
        `INSERT INTO installation_endpoints
          (installation_id, hostname, tunnel_name, status, delete_requested_at, created_at, updated_at)
         VALUES (?, ?, ?, 'deleting', ?, ?, ?)`,
      ).bind(`orphan-limited-${index}`, `c-${opaque}.${HOST_SUFFIX}`, `omb-c-${opaque}`, now, now, now);
    }));
    cloudflare.rateLimited.add("list_tunnels");
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);

    const attempted = await env.DB.prepare(
      `SELECT COUNT(*) AS count, MIN(last_error_code) AS code
         FROM installation_endpoints WHERE cleanup_attempts > 0`,
    ).first<{ code: string; count: number }>();
    expect(attempted?.count).toBeGreaterThan(0);
    expect(attempted?.count).toBeLessThanOrEqual(5);
    expect(attempted?.code).toBe("cf_rate_limited");
    expect(loggedJSON(logged, "managed endpoint cleanup sweep")[0]).toMatchObject({ rateLimited: true });
    vi.restoreAllMocks();
  });
});

/** When Cloudflare last refused the account a new resource; no row is never. */
async function capacityRejectedAt(account: string = PRIMARY_ACCOUNT): Promise<number | null> {
  const row = await env.DB.prepare(
    "SELECT capacity_rejected_at FROM managed_endpoint_account_capacity WHERE provider_account = ?",
  ).bind(account).first<{ capacity_rejected_at: number | null }>();
  return row?.capacity_rejected_at ?? null;
}

describe("managed endpoint provider capacity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports an exhausted tunnel quota as endpoint_capacity and answers locally while it lasts", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "capacity-owner@example.com");
    const established = await provisioned(worker, cloudflare, owner.token, "capacity-established");
    const first = await createInstallation(worker, owner.token, "capacity-first");
    const second = await createInstallation(worker, owner.token, "capacity-second");
    cloudflare.providerErrors.set("create_tunnel", 1_045);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const rejected = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: first.credential,
    });
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get("retry-after")).toBe("600");
    await expect(rejected.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(first.installation.id)).toMatchObject({
      last_error_code: "cf_api_1045",
      status: "error",
      tunnel_id: null,
    });
    expect(loggedJSON(logged, "managed endpoint reconcile failed")[0]).toMatchObject({
      capacity: true,
      errorCode: "cf_api_1045",
    });

    const callsBefore = cloudflare.calls.length;
    const deferred = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: second.credential,
    });
    expect(deferred.status).toBe(503);
    await expect(deferred.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(cloudflare.calls.length).toBe(callsBefore);

    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: established.credential,
    })).status).toBe(200);

    const health = await call(worker, "/healthz");
    const healthBody = await health.json<{ capacity: { providerRejectedAt: number | null; status: string } }>();
    expect(healthBody.capacity.status).toBe("full");
    expect(healthBody.capacity.providerRejectedAt).toEqual(expect.any(Number));

    cloudflare.providerErrors.clear();
    const now = Date.now();
    cloudflare.tunnels.set(`omb-c-${"e".repeat(32)}`, {
      id: "60000000-0000-4000-8000-000000000001",
      name: `omb-c-${"e".repeat(32)}`,
    });
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, hostname, tunnel_name, status, delete_requested_at, created_at, updated_at)
       VALUES ('orphan-capacity', ?, ?, 'deleting', ?, ?, ?)`,
    ).bind(`c-${"e".repeat(32)}.${HOST_SUFFIX}`, `omb-c-${"e".repeat(32)}`, now, now, now).run();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScheduledCleanup(worker);
    expect(await capacityRejectedAt()).toBeNull();
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: second.credential,
    })).status).toBe(200);
    vi.restoreAllMocks();
  });

  it("reports a quota rejection and its clearing in /healthz without waiting for the cached copy", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "capacity-health@example.com");
    const installation = await createInstallation(worker, owner.token, "capacity-health");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    type Health = { capacity: { providerRejectedAt: number | null; status: string } };
    const health = async () => (await (await call(worker, "/healthz")).json<Health>()).capacity;

    expect(await health()).toMatchObject({ providerRejectedAt: null, status: "unknown" });
    cloudflare.providerErrors.set("create_tunnel", 1_045);
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: installation.credential,
    })).status).toBe(503);
    expect(await health()).toMatchObject({ providerRejectedAt: expect.any(Number), status: "full" });

    cloudflare.providerErrors.clear();
    const now = Date.now();
    const tunnelName = `omb-c-${"f".repeat(32)}`;
    cloudflare.tunnels.set(tunnelName, { id: "60000000-0000-4000-8000-000000000002", name: tunnelName });
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, hostname, tunnel_name, status, delete_requested_at, created_at, updated_at)
       VALUES ('orphan-health', ?, ?, 'deleting', ?, ?, ?)`,
    ).bind(`c-${"f".repeat(32)}.${HOST_SUFFIX}`, tunnelName, now, now, now).run();
    const swept = await sweepManagedEndpointCleanup(env, readConfig(env), cloudflare.fetch, crypto.randomUUID());
    expect(swept.deleted).toBe(1);
    expect(await health()).toMatchObject({ providerRejectedAt: null, status: "unknown" });
    vi.restoreAllMocks();
  });

  it("treats the DNS record quota as capacity and keeps other failures as endpoint_unavailable", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "capacity-dns@example.com");
    const dnsFull = await createInstallation(worker, owner.token, "capacity-dns");
    const other = await createInstallation(worker, owner.token, "capacity-other");
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    cloudflare.providerErrors.set("create_dns", 81_045);
    const rejected = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: dnsFull.credential,
    });
    expect(rejected.status).toBe(503);
    await expect(rejected.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(cloudflare.tunnels.size).toBe(0);

    cloudflare.providerErrors.clear();
    await env.DB.prepare(
      "UPDATE managed_endpoint_account_capacity SET capacity_rejected_at = NULL WHERE provider_account = ?",
    ).bind(PRIMARY_ACCOUNT).run();
    cloudflare.failures.add("create_tunnel");
    const unavailable = await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: other.credential,
    });
    expect(unavailable.status).toBe(502);
    await expect(unavailable.json()).resolves.toEqual({ error: "endpoint_unavailable" });
    expect(await capacityRejectedAt()).toBeNull();
    vi.restoreAllMocks();
  });

  it("reports a Cloudflare API 429 as endpoint_rate_limited with a bounded Retry-After", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "rate-limited@example.com");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    cloudflare.rateLimited.add("create_tunnel");

    // [Cloudflare's Retry-After, what the desktop is told]
    const cases: Array<[string | null, string]> = [
      [null, "60"],
      ["120", "120"],
      ["1", "30"],
      ["3600", "300"],
      ["Wed, 21 Oct 2026 07:28:00 GMT", "60"],
    ];
    for (const [index, [providerRetryAfter, expected]] of cases.entries()) {
      cloudflare.rateLimitRetryAfter = providerRetryAfter;
      const installation = await createInstallation(worker, owner.token, `rate-limited-${index}`);
      const limited = await call(worker, "/v1/installations/self/endpoint", {
        method: "POST",
        token: installation.credential,
      });
      expect(limited.status).toBe(503);
      expect(limited.headers.get("retry-after")).toBe(expected);
      await expect(limited.json()).resolves.toEqual({ error: "endpoint_rate_limited" });
      expect(await endpointState(installation.installation.id)).toMatchObject({
        last_error_code: "cf_rate_limited",
        status: "error",
      });
    }
    expect(loggedJSON(logged, "managed endpoint reconcile failed")[0]).toMatchObject({
      capacity: false,
      errorCode: "cf_rate_limited",
    });
    expect(await capacityRejectedAt()).toBeNull();

    cloudflare.rateLimited.clear();
    const recovered = await createInstallation(worker, owner.token, "rate-limited-recovered");
    expect((await call(worker, "/v1/installations/self/endpoint", {
      method: "POST",
      token: recovered.credential,
    })).status).toBe(200);
    vi.restoreAllMocks();
  });

  it("alerts above 90% of the configured limits and reports usage in /healthz without secrets", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    cloudflare.tunnelTotalCount = 950;
    cloudflare.dnsTotalCount = 400;
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);
    const alerts = loggedJSON(errors, "managed endpoint capacity high");
    expect(alerts).toEqual([expect.objectContaining({
      alert: "managed_endpoint_capacity",
      full: false,
      limit: 1000,
      resource: "tunnels",
      thresholdPercent: 90,
      usagePercent: 95,
      used: 950,
    })]);

    const response = await call(worker, "/healthz");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({
      ok: true,
      service: "openmausbot-control-plane",
      capacity: {
        checkedAt: expect.any(Number),
        dnsRecords: { limit: 3500, used: 400 },
        providerRejectedAt: null,
        reclaim: { mode: "on", pending: 0 },
        status: "high",
        tunnels: { limit: 1000, used: 950 },
      },
    });
    for (const secret of [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_ZONE_ID]) {
      expect(text).not.toContain(secret);
    }

    errors.mockClear();
    await runScheduledCleanup(worker, { OMB_TUNNEL_LIMIT: "2000" });
    expect(loggedJSON(errors, "managed endpoint capacity high")).toEqual([]);
    cloudflare.tunnelTotalCount = 1000;
    cloudflare.dnsTotalCount = 3400;
    await runScheduledCleanup(worker);
    expect(loggedJSON(errors, "managed endpoint capacity high")).toEqual([
      expect.objectContaining({ full: true, resource: "tunnels", used: 1000 }),
      expect.objectContaining({ full: false, resource: "dns_records", used: 3400 }),
    ]);
    const full = await (await call(worker, "/healthz")).json<{ capacity: { status: string } }>();
    expect(full.capacity.status).toBe("full");
    vi.restoreAllMocks();
  });
});


const ENDPOINT_PATH = "/v1/installations/self/endpoint";
const SECOND_ACCOUNT_ID = "2b".repeat(16);
const SECOND_ZONE_ID = "3c".repeat(16);
const SECOND_SUFFIX = "mausbot.si";
const SECOND_TOKEN_SECRET = "CLOUDFLARE_API_TOKEN_MAUSBOT_SI";
const SECOND_TOKEN = "test-only-mausbot-si-api-token-with-no-real-access";

interface AccountsFixture {
  env: Env;
  first: FakeCloudflare;
  second: FakeCloudflare;
  vars: Record<string, string>;
  /** Requests no configured account owns, or that carry another account's token. */
  violations: string[];
  worker: TestWorker;
}

/** The primary account plus mausbot.si in a second account, each with its
 * own fake API behind a router that checks every request's token. */
function twoAccounts(entry: Record<string, unknown> = {}): AccountsFixture {
  const first = new FakeCloudflare();
  const second = new FakeCloudflare("b");
  const violations: string[] = [];
  const owners = new Map([
    [`accounts/${PRIMARY_ACCOUNT}`, { fake: first, token: env.CLOUDFLARE_API_TOKEN }],
    [`zones/${env.CLOUDFLARE_ZONE_ID}`, { fake: first, token: env.CLOUDFLARE_API_TOKEN }],
    [`accounts/${SECOND_ACCOUNT_ID}`, { fake: second, token: SECOND_TOKEN }],
    [`zones/${SECOND_ZONE_ID}`, { fake: second, token: SECOND_TOKEN }],
  ]);
  const fetch: CloudflareFetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const scope = /^\/client\/v4\/((?:accounts|zones)\/[^/]+)\//.exec(url.pathname)?.[1] ?? "";
    const owner = owners.get(scope);
    if (!owner) {
      violations.push(`no configured account owns ${url.pathname}`);
      return Response.json({ errors: [{ code: 10_000 }], result: null, success: false }, { status: 403 });
    }
    if (new Headers(init?.headers).get("authorization") !== `Bearer ${owner.token}`) {
      violations.push(`another account's token was sent to ${scope}`);
    }
    return owner.fake.fetch(input, init);
  };
  const vars = {
    CLOUDFLARE_ENDPOINT_ACCOUNTS: JSON.stringify([{
      accountId: SECOND_ACCOUNT_ID,
      zoneId: SECOND_ZONE_ID,
      companionHostSuffix: SECOND_SUFFIX,
      apiTokenSecret: SECOND_TOKEN_SECRET,
      ...entry,
    }]),
    [SECOND_TOKEN_SECRET]: SECOND_TOKEN,
  };
  return { env: { ...env, ...vars } as unknown as Env, first, second, vars, violations, worker: createWorker(fetch) };
}

interface SnapshotFields {
  capacity_rejected_at?: number | null;
  capacity_rejected_code?: string | null;
  checked_at?: number | null;
  dns_record_count?: number | null;
  dormant_endpoints?: number;
  tunnel_count?: number | null;
}

/** An account's capacity row as a scan (scanned now unless told otherwise)
 * and any refusal left it. */
async function setSnapshot(account: string, fields: SnapshotFields): Promise<void> {
  const row = {
    capacity_rejected_at: null,
    capacity_rejected_code: null,
    checked_at: Date.now(),
    dns_record_count: null,
    dormant_endpoints: 0,
    tunnel_count: null,
    ...fields,
  };
  await env.DB.prepare(
    `INSERT OR REPLACE INTO managed_endpoint_account_capacity
       (provider_account, tunnel_count, dns_record_count, dormant_endpoints, checked_at,
        capacity_rejected_at, capacity_rejected_code, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
  ).bind(
    account,
    row.tunnel_count,
    row.dns_record_count,
    row.dormant_endpoints,
    row.checked_at,
    row.capacity_rejected_at,
    row.capacity_rejected_code,
  ).run();
}

/** The primary account is out of tunnels and has refused one; the second has room. */
async function primaryRefusing(): Promise<void> {
  await setSnapshot(PRIMARY_ACCOUNT, {
    capacity_rejected_at: Date.now(),
    capacity_rejected_code: "cf_tunnel_quota",
    tunnel_count: 1000,
  });
  await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 10 });
}

async function provisionIn(
  fixture: AccountsFixture,
  accountToken: string,
  clientInstanceId: string,
  options: { appVersion?: string; body?: unknown } = {},
) {
  const installation = await createInstallation(fixture.worker, accountToken, clientInstanceId, options.appVersion);
  const response = await call(fixture.worker, ENDPOINT_PATH, {
    body: options.body,
    env: fixture.env,
    method: "POST",
    token: installation.credential,
  });
  return { credential: installation.credential, id: installation.installation.id, response };
}

/** What a finished idle reclaim leaves: no tunnel or record, while the row
 * keeps its hostname and account for the owner's return. */
async function reclaimedEarlier(fake: FakeCloudflare, installationId: string): Promise<EndpointState> {
  const state = await endpointState(installationId);
  fake.tunnels.delete(state.tunnel_name);
  fake.dns.delete(state.hostname);
  const at = Date.now() - DAY_MS;
  await env.DB.prepare(
    `UPDATE installation_endpoints
        SET status = 'deleted', tunnel_id = NULL, dns_record_id = NULL,
            reclaim_requested_at = ?, delete_requested_at = ?
      WHERE installation_id = ?`,
  ).bind(at, at, installationId).run();
  return state;
}

/** A row the sweep deletes (its installation is gone) whose tunnel and
 * record are live in `fake`. */
async function orphanIn(
  fake: FakeCloudflare,
  account: string,
  suffix: string,
  opaque: string,
  deleteRequestedAt = Date.now(),
) {
  const installationId = `orphan-${opaque}`;
  const tunnelName = `omb-c-${opaque}`;
  const hostname = `c-${opaque}.${suffix}`;
  const tunnelId = `${opaque.slice(0, 8)}-0000-4000-8000-${opaque.slice(-12)}`;
  fake.tunnels.set(tunnelName, { id: tunnelId, name: tunnelName });
  fake.dns.set(hostname, {
    content: `${tunnelId}.cfargotunnel.com`,
    id: `dns-${opaque}`,
    name: hostname,
    proxied: true,
    type: "CNAME",
  });
  await env.DB.prepare(
    `INSERT INTO installation_endpoints
      (installation_id, provider_account, hostname, tunnel_name, status, delete_requested_at,
       created_at, updated_at)
     VALUES (?, ?, ?, ?, 'deleting', ?, ?, ?)`,
  ).bind(installationId, account, hostname, tunnelName, deleteRequestedAt, deleteRequestedAt, deleteRequestedAt).run();
  return { hostname, installationId, tunnelName };
}

const ON_SECOND_ACCOUNT = /^c-[0-9a-f]{32}\.mausbot\.si$/;

describe("managed endpoints in several Cloudflare accounts", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("creates a new endpoint in the account with the most room, with that account's token only", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-room@example.com");
    // Room: 10 tunnels in the primary account, 990 in the second.
    await setSnapshot(PRIMARY_ACCOUNT, { dns_record_count: 400, tunnel_count: 990 });
    await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 4, tunnel_count: 10 });

    const created = await provisionIn(fixture, owner.token, "accounts-room");
    expect(created.response.status).toBe(200);
    const payload = await created.response.json<{
      connectorToken: string;
      endpoint: { hostname: string; url: string };
    }>();
    expect(payload.connectorToken).toBe(CONNECTOR_TOKEN);
    expect(payload.endpoint.hostname).toMatch(ON_SECOND_ACCOUNT);
    expect(payload.endpoint.url).toBe(`https://${payload.endpoint.hostname}`);
    const state = await endpointState(created.id);
    expect(state).toMatchObject({
      hostname: payload.endpoint.hostname,
      provider_account: SECOND_ACCOUNT_ID,
      status: "ready",
    });
    const tunnel = fixture.second.tunnels.get(state.tunnel_name);
    expect(tunnel?.id).toBe(state.tunnel_id);
    expect(fixture.second.dns.get(payload.endpoint.hostname)).toMatchObject({
      content: `${tunnel?.id}.cfargotunnel.com`,
      proxied: true,
    });
    expect(fixture.first.calls).toEqual([]);
    expect(fixture.violations).toEqual([]);
  });

  it("moves a new endpoint in the same request when its account answers 429 at the tunnel cap", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-cap@example.com");
    // At the last scan the primary account had the most room. It has filled
    // since, and Cloudflare now answers its tunnel creation with a 429.
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 500 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 900 });
    fixture.first.tunnelTotalCount = 1000;
    fixture.first.rateLimited.add("create_tunnel");
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);

    const moved = await provisionIn(fixture, owner.token, "accounts-cap");
    expect(moved.response.status).toBe(200);
    const payload = await moved.response.json<{ endpoint: { hostname: string } }>();
    expect(payload.endpoint.hostname).toMatch(ON_SECOND_ACCOUNT);
    expect(await endpointState(moved.id)).toMatchObject({
      hostname: payload.endpoint.hostname,
      provider_account: SECOND_ACCOUNT_ID,
      status: "ready",
    });
    expect(fixture.first.tunnels.size).toBe(0);
    expect(fixture.first.dns.size).toBe(0);
    expect(fixture.first.calls.map((entry) => entry.method)).toEqual(["GET", "POST", "GET", "GET", "GET"]);
    const gate = await env.DB.prepare(
      `SELECT capacity_rejected_at, capacity_rejected_code
         FROM managed_endpoint_account_capacity WHERE provider_account = ?`,
    ).bind(PRIMARY_ACCOUNT).first();
    expect(gate).toEqual({ capacity_rejected_at: expect.any(Number), capacity_rejected_code: "cf_tunnel_quota" });
    expect(loggedJSON(logged, "managed endpoint relocated")).toEqual([
      expect.objectContaining({ from: HOST_SUFFIX, to: SECOND_SUFFIX }),
    ]);

    const callsBefore = fixture.first.calls.length;
    const next = await provisionIn(fixture, owner.token, "accounts-cap-next");
    expect(next.response.status).toBe(200);
    expect(await endpointState(next.id)).toMatchObject({ provider_account: SECOND_ACCOUNT_ID });
    expect(fixture.first.calls).toHaveLength(callsBefore);
    expect(fixture.violations).toEqual([]);
  });

  it("treats a 429 at the tunnel cap as capacity when there is only one account", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "single-cap@example.com");
    const first = await createInstallation(worker, owner.token, "single-cap-first");
    const second = await createInstallation(worker, owner.token, "single-cap-second");
    cloudflare.tunnelTotalCount = 1000;
    cloudflare.rateLimited.add("create_tunnel");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    const refused = await call(worker, ENDPOINT_PATH, { method: "POST", token: first.credential });
    expect(refused.status).toBe(503);
    expect(refused.headers.get("retry-after")).toBe("600");
    await expect(refused.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(first.installation.id)).toMatchObject({
      last_error_code: "cf_tunnel_quota",
      provider_account: PRIMARY_ACCOUNT,
      status: "error",
      tunnel_id: null,
    });
    expect(loggedJSON(errors, "managed endpoint reconcile failed")).toEqual([expect.objectContaining({
      capacity: true,
      errorCode: "cf_tunnel_quota",
      hostSuffix: HOST_SUFFIX,
    })]);
    expect(await capacityRejectedAt()).toEqual(expect.any(Number));
    expect(cloudflare.tunnels.size).toBe(0);

    const callsBefore = cloudflare.calls.length;
    const deferred = await call(worker, ENDPOINT_PATH, { method: "POST", token: second.credential });
    expect(deferred.status).toBe(503);
    await expect(deferred.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(cloudflare.calls).toHaveLength(callsBefore);
    const health = await (await call(worker, "/healthz")).json<{
      capacity: { providerRejectedAt: number | null; status: string };
    }>();
    expect(health.capacity).toMatchObject({ providerRejectedAt: expect.any(Number), status: "full" });
  });

  it("uses a fresh scan to classify a create 429 when the tunnel count is rate limited too", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "cap-from-scan@example.com");
    const installation = await createInstallation(worker, owner.token, "cap-from-scan");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 1000 });
    cloudflare.rateLimited.add("create_tunnel");
    cloudflare.rateLimited.add("scan_tunnels");
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const refused = await call(worker, ENDPOINT_PATH, { method: "POST", token: installation.credential });
    expect(refused.status).toBe(503);
    await expect(refused.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(installation.installation.id)).toMatchObject({ last_error_code: "cf_tunnel_quota" });

    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 1000 });
    cloudflare.rateLimited.delete("scan_tunnels");
    cloudflare.omitTunnelTotal = true;
    const untotalled = await createInstallation(worker, owner.token, "cap-from-scan-untotalled");
    const refusedAgain = await call(worker, ENDPOINT_PATH, { method: "POST", token: untotalled.credential });
    expect(refusedAgain.status).toBe(503);
    await expect(refusedAgain.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(untotalled.installation.id)).toMatchObject({ last_error_code: "cf_tunnel_quota" });
  });

  it("judges a create 429 by the scan less what cleanup has deleted since", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "cap-after-sweep@example.com");
    const installation = await createInstallation(worker, owner.token, "cap-after-sweep");
    const orphan = await orphanIn(cloudflare, PRIMARY_ACCOUNT, HOST_SUFFIX, "a".repeat(32));
    cloudflare.tunnelTotalCount = 1000;
    cloudflare.dnsTotalCount = 500;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runScheduledCleanup(worker);
    expect(await endpointState(orphan.installationId)).toMatchObject({ status: "deleted" });
    expect(await env.DB.prepare(
      "SELECT tunnel_count, dns_record_count FROM managed_endpoint_account_capacity WHERE provider_account = ?",
    ).bind(PRIMARY_ACCOUNT).first()).toEqual({ dns_record_count: 499, tunnel_count: 999 });

    // The account has a free tunnel, so a 429 on creation and the count is no quota.
    cloudflare.rateLimited.add("create_tunnel");
    cloudflare.rateLimited.add("scan_tunnels");
    const limited = await call(worker, ENDPOINT_PATH, { method: "POST", token: installation.credential });
    expect(limited.status).toBe(503);
    await expect(limited.json()).resolves.toEqual({ error: "endpoint_rate_limited" });
    expect(await endpointState(installation.installation.id)).toMatchObject({ last_error_code: "cf_rate_limited" });
    expect(await capacityRejectedAt()).toBeNull();
  });

  it("keeps a 429 below the tunnel cap a rate limit that closes nothing and moves nothing", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-throttled@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 500 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 900 });
    fixture.first.tunnelTotalCount = 500;
    fixture.first.rateLimited.add("create_tunnel");
    fixture.first.rateLimitRetryAfter = "120";
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const throttled = await provisionIn(fixture, owner.token, "accounts-throttled");
    expect(throttled.response.status).toBe(503);
    expect(throttled.response.headers.get("retry-after")).toBe("120");
    await expect(throttled.response.json()).resolves.toEqual({ error: "endpoint_rate_limited" });
    const state = await endpointState(throttled.id);
    expect(state).toMatchObject({ last_error_code: "cf_rate_limited", provider_account: PRIMARY_ACCOUNT, status: "error" });
    expect(state.hostname.endsWith(`.${HOST_SUFFIX}`)).toBe(true);
    expect(await capacityRejectedAt(PRIMARY_ACCOUNT)).toBeNull();

    fixture.first.rateLimited.add("scan_tunnels");
    await env.DB.prepare("DELETE FROM managed_endpoint_account_capacity").run();
    const unproven = await provisionIn(fixture, owner.token, "accounts-unproven");
    expect(unproven.response.status).toBe(503);
    await expect(unproven.response.json()).resolves.toEqual({ error: "endpoint_rate_limited" });
    expect(await endpointState(unproven.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    expect(await capacityRejectedAt(PRIMARY_ACCOUNT)).toBeNull();
    expect(fixture.second.calls).toEqual([]);
    expect(fixture.violations).toEqual([]);
  });

  it("never moves an endpoint that handed out its address", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-stay@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 10 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 900 });
    const kept = await provisionIn(fixture, owner.token, "accounts-stay-ready");
    const away = await provisionIn(fixture, owner.token, "accounts-stay-away");
    expect([kept.response.status, away.response.status]).toEqual([200, 200]);
    const keptState = await endpointState(kept.id);
    const awayState = await reclaimedEarlier(fixture.first, away.id);
    expect(keptState.provider_account).toBe(PRIMARY_ACCOUNT);
    await primaryRefusing();
    fixture.first.providerErrors.set("create_tunnel", 1_045);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const renewed = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: kept.credential });
    expect(renewed.status).toBe(200);
    await expect(renewed.json()).resolves.toMatchObject({ endpoint: { hostname: keptState.hostname } });
    expect(await endpointState(kept.id)).toMatchObject({
      provider_account: PRIMARY_ACCOUNT,
      status: "ready",
      tunnel_id: keptState.tunnel_id,
    });

    const waiting = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: away.credential });
    expect(waiting.status).toBe(503);
    await expect(waiting.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(away.id)).toMatchObject({
      hostname: awayState.hostname,
      provider_account: PRIMARY_ACCOUNT,
      status: "deleted",
    });
    expect(fixture.second.calls).toEqual([]);

    await orphanIn(fixture.first, PRIMARY_ACCOUNT, HOST_SUFFIX, "d".repeat(32));
    fixture.first.providerErrors.clear();
    await runScheduledCleanup(fixture.worker, fixture.vars);
    expect(await capacityRejectedAt(PRIMARY_ACCOUNT)).toBeNull();
    const back = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: away.credential });
    expect(back.status).toBe(200);
    await expect(back.json()).resolves.toMatchObject({ endpoint: { url: `https://${awayState.hostname}` } });
    const returned = await endpointState(away.id);
    expect(returned).toMatchObject({ hostname: awayState.hostname, provider_account: PRIMARY_ACCOUNT, status: "ready" });
    expect(fixture.first.tunnels.get(awayState.tunnel_name)?.id).toBe(returned.tunnel_id);
    expect(fixture.second.tunnels.size).toBe(0);
    expect(fixture.violations).toEqual([]);
  });

  it("moves a row that never got an endpoint, but adopts a tunnel an interrupted request left", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-stuck@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 1000 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 10 });
    fixture.first.tunnelTotalCount = 1000;
    fixture.first.rateLimited.add("create_tunnel");
    // Rows the primary account's 429s left in error before there was a second account.
    const stuck = await createInstallation(fixture.worker, owner.token, "accounts-stuck");
    const interrupted = await createInstallation(fixture.worker, owner.token, "accounts-interrupted");
    const now = Date.now();
    for (const [installation, opaque] of [[stuck, "5".repeat(32)], [interrupted, "6".repeat(32)]] as const) {
      await env.DB.prepare(
        `INSERT INTO installation_endpoints
          (installation_id, hostname, tunnel_name, status, last_error_code, created_at, updated_at)
         VALUES (?, ?, ?, 'error', 'cf_rate_limited', ?, ?)`,
      ).bind(installation.installation.id, `c-${opaque}.${HOST_SUFFIX}`, `omb-c-${opaque}`, now, now).run();
    }
    // An earlier create for the second row committed before its response was lost.
    const leftBehind: FakeTunnel = { id: "60000000-0000-4000-8000-000000000066", name: `omb-c-${"6".repeat(32)}` };
    fixture.first.tunnels.set(leftBehind.name, leftBehind);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const moved = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: stuck.credential });
    expect(moved.status).toBe(200);
    expect(await endpointState(stuck.installation.id)).toMatchObject({
      hostname: expect.stringMatching(ON_SECOND_ACCOUNT),
      provider_account: SECOND_ACCOUNT_ID,
      status: "ready",
    });

    const adopted = await call(fixture.worker, ENDPOINT_PATH, {
      env: fixture.env,
      method: "POST",
      token: interrupted.credential,
    });
    expect(adopted.status).toBe(200);
    expect(await endpointState(interrupted.installation.id)).toMatchObject({
      hostname: `c-${"6".repeat(32)}.${HOST_SUFFIX}`,
      provider_account: PRIMARY_ACCOUNT,
      status: "ready",
      tunnel_id: leftBehind.id,
    });
    expect(fixture.second.tunnels.size).toBe(1);
    expect(fixture.violations).toEqual([]);
  });

  it("moves a new endpoint in the same request when its zone refuses the DNS record, giving its tunnel back", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200 });
    const owner = await signIn(fixture.worker, "accounts-dns-full@example.com");
    // At the last scan mausbot.si had the most room; its zone has filled since.
    await setSnapshot(PRIMARY_ACCOUNT, { dns_record_count: 995, tunnel_count: 974 });
    await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 150, tunnel_count: 230 });
    fixture.second.providerErrors.set("create_dns", 81_045);
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const moved = await provisionIn(fixture, owner.token, "accounts-dns-full");
    expect(moved.response.status).toBe(200);
    const payload = await moved.response.json<{ connectorToken: string; endpoint: { hostname: string } }>();
    expect(payload.connectorToken).toBe(CONNECTOR_TOKEN);
    expect(payload.endpoint.hostname.endsWith(`.${HOST_SUFFIX}`)).toBe(true);
    expect(await endpointState(moved.id)).toMatchObject({
      hostname: payload.endpoint.hostname,
      provider_account: PRIMARY_ACCOUNT,
      status: "ready",
    });
    const created = fixture.second.calls.filter((entry) => (
      entry.method === "POST" && new URL(entry.url).pathname.endsWith("/cfd_tunnel")
    ));
    expect(created).toHaveLength(1);
    expect(fixture.second.tunnels.size).toBe(0);
    expect(fixture.second.dns.size).toBe(0);
    expect(deleteURLs(fixture.second)).toEqual([expect.stringMatching(/\/cfd_tunnel\/b0000000-/)]);
    expect(await env.DB.prepare(
      `SELECT capacity_rejected_at, capacity_rejected_code
         FROM managed_endpoint_account_capacity WHERE provider_account = ?`,
    ).bind(SECOND_ACCOUNT_ID).first()).toEqual({
      capacity_rejected_at: expect.any(Number),
      capacity_rejected_code: "cf_api_81045",
    });
    expect(loggedJSON(logged, "managed endpoint relocated")).toEqual([
      expect.objectContaining({ from: SECOND_SUFFIX, to: HOST_SUFFIX }),
    ]);

    // The full zone is closed: the next endpoint goes straight to the primary.
    const callsBefore = fixture.second.calls.length;
    const next = await provisionIn(fixture, owner.token, "accounts-dns-full-next");
    expect(next.response.status).toBe(200);
    expect(await endpointState(next.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    expect(fixture.second.calls).toHaveLength(callsBefore);
    expect(fixture.violations).toEqual([]);
  });

  it("gives back the tunnel of a row stranded without a DNS record, then moves it or answers locally", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200 });
    const owner = await signIn(fixture.worker, "accounts-stranded@example.com");
    // What an interrupted request leaves in mausbot.si: a tunnel that never
    // connected, no DNS record, and a row its app keeps retrying.
    const stranded = async (clientInstanceId: string, opaque: string) => {
      const installation = await createInstallation(fixture.worker, owner.token, clientInstanceId);
      const tunnel: FakeTunnel = { id: `${opaque.slice(0, 8)}-0000-4000-8000-${opaque.slice(-12)}`, name: `omb-c-${opaque}` };
      neverRan(tunnel, 1);
      fixture.second.tunnels.set(tunnel.name, tunnel);
      const now = Date.now();
      await env.DB.prepare(
        `INSERT INTO installation_endpoints
          (installation_id, provider_account, hostname, tunnel_name, tunnel_id, status, last_error_code,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'error', 'cf_api_81045', ?, ?)`,
      ).bind(installation.installation.id, SECOND_ACCOUNT_ID, `c-${opaque}.${SECOND_SUFFIX}`, tunnel.name, tunnel.id, now, now).run();
      return { credential: installation.credential, id: installation.installation.id, tunnel };
    };
    const movable = await stranded("accounts-stranded-move", "a1".repeat(16));
    const waiting = await stranded("accounts-stranded-wait", "a2".repeat(16));
    await setSnapshot(PRIMARY_ACCOUNT, { dns_record_count: 995, tunnel_count: 974 });
    await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 200, tunnel_count: 230 });
    fixture.second.providerErrors.set("create_dns", 81_045);
    const post = (credential: string) => call(fixture.worker, ENDPOINT_PATH, {
      env: fixture.env,
      method: "POST",
      token: credential,
    });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const moved = await post(movable.credential);
    expect(moved.status).toBe(200);
    expect(await endpointState(movable.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT, status: "ready" });
    expect(fixture.second.tunnels.has(movable.tunnel.name)).toBe(false);
    expect(deleteURLs(fixture.second)).toEqual([expect.stringContaining(movable.tunnel.id)]);

    // With nowhere to go it still gives the tunnel back, so its next tries
    // are answered without calling Cloudflare while the zone is closed.
    await setSnapshot(PRIMARY_ACCOUNT, {
      capacity_rejected_at: Date.now(),
      capacity_rejected_code: "cf_tunnel_quota",
      dns_record_count: 995,
      tunnel_count: 1000,
    });
    const refused = await post(waiting.credential);
    expect(refused.status).toBe(503);
    await expect(refused.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(waiting.id)).toMatchObject({
      last_error_code: "cf_api_81045",
      provider_account: SECOND_ACCOUNT_ID,
      status: "error",
      tunnel_id: null,
    });
    expect(fixture.second.tunnels.has(waiting.tunnel.name)).toBe(false);
    const callsBefore = fixture.second.calls.length;
    const again = await post(waiting.credential);
    expect(again.status).toBe(503);
    await expect(again.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(fixture.second.calls).toHaveLength(callsBefore);
    expect(fixture.first.tunnels.size).toBe(1);
    expect(fixture.violations).toEqual([]);
  });

  it("moves a row that never got an address out of an account its scan shows full, without trying it", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200 });
    const owner = await signIn(fixture.worker, "accounts-full-scan@example.com");
    const waiting = await createInstallation(fixture.worker, owner.token, "accounts-full-scan");
    const opaque = "e1".repeat(16);
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, provider_account, hostname, tunnel_name, status, last_error_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'error', 'cf_api_81045', ?, ?)`,
    ).bind(waiting.installation.id, SECOND_ACCOUNT_ID, `c-${opaque}.${SECOND_SUFFIX}`, `omb-c-${opaque}`, now, now).run();
    // mausbot.si refused it a record eleven minutes ago: that refusal no
    // longer closes the account, but its zone is still full.
    await setSnapshot(PRIMARY_ACCOUNT, { dns_record_count: 995, tunnel_count: 974 });
    await setSnapshot(SECOND_ACCOUNT_ID, {
      capacity_rejected_at: now - 11 * 60_000,
      capacity_rejected_code: "cf_api_81045",
      dns_record_count: 200,
      tunnel_count: 230,
    });
    fixture.second.providerErrors.set("create_dns", 81_045);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const moved = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: waiting.credential });
    expect(moved.status).toBe(200);
    expect(await endpointState(waiting.installation.id)).toMatchObject({
      hostname: expect.not.stringMatching(ON_SECOND_ACCOUNT),
      provider_account: PRIMARY_ACCOUNT,
      status: "ready",
    });
    // Only the two lookups that prove nothing is left there under its names.
    expect(fixture.second.calls.map((entry) => entry.method)).toEqual(["GET", "GET"]);
    expect(fixture.violations).toEqual([]);
  });

  it("keeps an endpoint that handed out its address in its own account when the zone refuses the record", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200 });
    const owner = await signIn(fixture.worker, "accounts-dns-full-stay@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 900 });
    await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 10, tunnel_count: 10 });
    const away = await provisionIn(fixture, owner.token, "accounts-dns-full-stay");
    const live = await provisionIn(fixture, owner.token, "accounts-dns-full-live");
    expect([away.response.status, live.response.status]).toEqual([200, 200]);
    const awayState = await reclaimedEarlier(fixture.second, away.id);
    expect(awayState.provider_account).toBe(SECOND_ACCOUNT_ID);
    // A reclaim stopped between its two deletes: the record is gone, the
    // tunnel reconnected and its desktop is still running it.
    const liveState = await endpointState(live.id);
    const liveTunnel = fixture.second.tunnels.get(liveState.tunnel_name);
    if (!liveTunnel) throw new Error("second account tunnel missing");
    connected(liveTunnel);
    fixture.second.dns.delete(liveState.hostname);
    await env.DB.prepare(
      `UPDATE installation_endpoints
          SET status = 'error', dns_record_id = NULL, last_error_code = 'reclaim_cancelled'
        WHERE installation_id = ?`,
    ).bind(live.id).run();
    // Both owners come back after the zone has filled.
    fixture.second.providerErrors.set("create_dns", 81_045);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const waiting = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: away.credential });
    expect(waiting.status).toBe(503);
    await expect(waiting.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(away.id)).toMatchObject({
      hostname: awayState.hostname,
      last_error_code: "cf_api_81045",
      provider_account: SECOND_ACCOUNT_ID,
      status: "error",
      tunnel_id: null,
    });
    expect(fixture.second.tunnels.has(awayState.tunnel_name)).toBe(false);
    expect(await capacityRejectedAt(SECOND_ACCOUNT_ID)).toEqual(expect.any(Number));

    const kept = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: live.credential });
    expect(kept.status).toBe(503);
    await expect(kept.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(live.id)).toMatchObject({
      hostname: liveState.hostname,
      last_error_code: "cf_api_81045",
      provider_account: SECOND_ACCOUNT_ID,
      status: "error",
      tunnel_id: liveTunnel.id,
    });
    expect(fixture.second.tunnels.get(liveState.tunnel_name)?.id).toBe(liveTunnel.id);
    expect(deleteURLs(fixture.second).some((url) => url.includes(liveTunnel.id))).toBe(false);
    expect(fixture.first.calls).toEqual([]);
    expect(fixture.violations).toEqual([]);
  });

  it("never deletes a tunnel it cannot prove is its own after the zone refuses the record", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200 });
    const owner = await signIn(fixture.worker, "accounts-dns-full-identity@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 900 });
    await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 10, tunnel_count: 10 });
    fixture.second.providerErrors.set("create_dns", 81_045);
    const gate = fixture.second.pauseNext("create_dns");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const pending = provisionIn(fixture, owner.token, "accounts-dns-full-identity");
    await gate.entered;
    // Someone renames the tunnel while the record is being refused.
    const tunnel = [...fixture.second.tunnels.values()][0];
    if (!tunnel) throw new Error("second account tunnel missing");
    tunnel.name = "repurposed-tunnel";
    gate.release();
    const refused = await pending;

    expect(refused.response.status).toBe(502);
    expect(deleteURLs(fixture.second)).toEqual([]);
    expect([...fixture.second.tunnels.values()]).toEqual([expect.objectContaining({ id: tunnel.id, name: "repurposed-tunnel" })]);
    expect(await endpointState(refused.id)).toMatchObject({
      last_error_code: "tunnel_identity_conflict",
      provider_account: SECOND_ACCOUNT_ID,
      tunnel_id: tunnel.id,
    });
    expect(fixture.first.calls).toEqual([]);
    expect(fixture.violations).toEqual([]);
  });

  it("lets an endpoint reclaimed before it ever handed out an address still move", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-reclaimed-unready@example.com");
    const installation = await createInstallation(fixture.worker, owner.token, "accounts-reclaimed-unready");
    const opaque = "d1".repeat(16);
    const tunnel: FakeTunnel = { id: `${opaque.slice(0, 8)}-0000-4000-8000-${opaque.slice(-12)}`, name: `omb-c-${opaque}` };
    neverRan(tunnel, 30);
    fixture.first.tunnels.set(tunnel.name, tunnel);
    const longAgo = Date.now() - 30 * DAY_MS;
    // A failed allocation left a tunnel and no record, and its app went quiet.
    await env.DB.batch([
      env.DB.prepare("UPDATE installations SET created_at = ?, last_seen_at = ? WHERE id = ?")
        .bind(longAgo, longAgo, installation.installation.id),
      env.DB.prepare(
        `INSERT INTO installation_endpoints
          (installation_id, hostname, tunnel_name, tunnel_id, status, last_error_code, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'error', 'cf_api_81045', ?, ?)`,
      ).bind(installation.installation.id, `c-${opaque}.${HOST_SUFFIX}`, tunnel.name, tunnel.id, longAgo, longAgo),
    ]);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(fixture.worker, { ...fixture.vars, OMB_TUNNEL_OFFLINE_RECLAIM_DAYS: "3" });
    expect(await endpointState(installation.installation.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(fixture.first.tunnels.has(tunnel.name)).toBe(false);
    expect(await env.DB.prepare("SELECT last_reconciled_at FROM installation_endpoints WHERE installation_id = ?")
      .bind(installation.installation.id).first()).toEqual({ last_reconciled_at: null });

    // Its app comes back while the primary is full: nobody knows its
    // hostname, so it takes one where there is room.
    await primaryRefusing();
    const back = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: installation.credential });
    expect(back.status).toBe(200);
    expect(await endpointState(installation.installation.id)).toMatchObject({
      hostname: expect.stringMatching(ON_SECOND_ACCOUNT),
      provider_account: SECOND_ACCOUNT_ID,
      status: "ready",
    });
    expect(fixture.violations).toEqual([]);
  });

  it("gives an account with minAppVersion only to installations that report at least that release", async () => {
    const fixture = twoAccounts({ minAppVersion: "0.1.103" });
    const owner = await signIn(fixture.worker, "accounts-version@example.com");
    await primaryRefusing();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    // Registered by a release that cannot pair a desktop with mausbot.si: it
    // stays with the full account.
    const old = await provisionIn(fixture, owner.token, "accounts-version", { appVersion: "0.1.102" });
    expect(old.response.status).toBe(503);
    await expect(old.response.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(old.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });

    const updated = await call(fixture.worker, ENDPOINT_PATH, {
      body: { appVersion: "0.1.103" },
      env: fixture.env,
      method: "POST",
      token: old.credential,
    });
    expect(updated.status).toBe(200);
    expect(await endpointState(old.id)).toMatchObject({
      hostname: expect.stringMatching(ON_SECOND_ACCOUNT),
      provider_account: SECOND_ACCOUNT_ID,
    });
    const recorded = await env.DB.prepare("SELECT app_version FROM installations WHERE id = ?")
      .bind(old.id).first<{ app_version: string | null }>();
    expect(recorded?.app_version).toBe("0.1.103");

    for (const [index, appVersion] of ["0.1.103-beta.1", "unknown", undefined].entries()) {
      const gated = await provisionIn(fixture, owner.token, `accounts-version-${index}`, {
        body: appVersion === undefined ? undefined : { appVersion },
      });
      expect(gated.response.status, appVersion).toBe(503);
      expect(await endpointState(gated.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    }
    expect(fixture.second.tunnels.size).toBe(1);
    expect(fixture.violations).toEqual([]);
  });

  it("rejects a malformed endpoint request body before any provider call", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-body@example.com");
    const installation = await createInstallation(fixture.worker, owner.token, "accounts-body", "0.1.102");
    const post = (options: CallOptions) => call(fixture.worker, ENDPOINT_PATH, {
      env: fixture.env,
      method: "POST",
      token: installation.credential,
      ...options,
    });

    const seenAt = Date.now() - 3 * DAY_MS;
    await env.DB.prepare("UPDATE installations SET last_seen_at = ? WHERE id = ?")
      .bind(seenAt, installation.installation.id).run();
    for (const body of [{ appVersion: 103 }, { appVersion: " " }, { appVersion: "0.1.103", name: "Mac" }, ["0.1.103"]]) {
      const rejected = await post({ body });
      expect(rejected.status, JSON.stringify(body)).toBe(400);
      await expect(rejected.json()).resolves.toEqual({ error: "invalid_request" });
    }
    expect((await post({ rawBody: "{" })).status).toBe(400);
    const wrongType = await post({ contentType: "text/plain", rawBody: "appVersion=0.1.103" });
    expect(wrongType.status).toBe(415);
    await expect(wrongType.json()).resolves.toEqual({ error: "unsupported_media_type" });
    expect(fixture.first.calls).toEqual([]);
    expect(fixture.second.calls).toEqual([]);
    expect(await env.DB.prepare("SELECT 1 FROM installation_endpoints WHERE installation_id = ?")
      .bind(installation.installation.id).first()).toBeNull();
    // A rejected body is still a sighting, as on the relay-token route, but it never stores a release.
    const stored = await env.DB.prepare("SELECT app_version, last_seen_at FROM installations WHERE id = ?")
      .bind(installation.installation.id).first<{ app_version: string; last_seen_at: number }>();
    expect(stored?.app_version).toBe("0.1.102");
    expect(stored?.last_seen_at).toBeGreaterThan(seenAt);
  });

  it("gives a new account no endpoints until its first capacity scan", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-unscanned@example.com");
    fixture.first.tunnelTotalCount = 900;
    const before = await provisionIn(fixture, owner.token, "accounts-unscanned-before");
    expect(before.response.status).toBe(200);
    expect(await endpointState(before.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });

    // A scan over 30 minutes old does not count, however much room it saw.
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 900 });
    await setSnapshot(SECOND_ACCOUNT_ID, { checked_at: Date.now() - 31 * 60_000, tunnel_count: 0 });
    const stale = await provisionIn(fixture, owner.token, "accounts-unscanned-stale");
    expect(stale.response.status).toBe(200);
    expect(await endpointState(stale.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    expect(fixture.second.calls).toEqual([]);

    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await runScheduledCleanup(fixture.worker, fixture.vars);
    const after = await provisionIn(fixture, owner.token, "accounts-unscanned-after");
    expect(after.response.status).toBe(200);
    expect(await endpointState(after.id)).toMatchObject({ provider_account: SECOND_ACCOUNT_ID });
    expect(fixture.violations).toEqual([]);
  });

  it("counts dormant endpoints in the scan but gives them no room when ranking", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-dormant@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 10 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 900 });
    const away = await provisionIn(fixture, owner.token, "accounts-dormant-away");
    expect(away.response.status).toBe(200);
    await reclaimedEarlier(fixture.first, away.id);
    // 100 tunnels free in each account: the reclaimed endpoint holds neither
    // a tunnel nor a record, so the tie goes to configuration order.
    fixture.first.tunnelTotalCount = 900;
    fixture.second.tunnelTotalCount = 900;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(fixture.worker, fixture.vars);
    const snapshots = await env.DB.prepare(
      `SELECT provider_account, tunnel_count, dormant_endpoints
         FROM managed_endpoint_account_capacity ORDER BY provider_account`,
    ).all();
    expect(snapshots.results).toEqual([
      { dormant_endpoints: 1, provider_account: PRIMARY_ACCOUNT, tunnel_count: 900 },
      { dormant_endpoints: 0, provider_account: SECOND_ACCOUNT_ID, tunnel_count: 900 },
    ]);
    const next = await provisionIn(fixture, owner.token, "accounts-dormant-next");
    expect(next.response.status).toBe(200);
    expect(await endpointState(next.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    expect(fixture.violations).toEqual([]);
  });

  it("sends a new endpoint to the account with free room, never into a full zone", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200, minAppVersion: "0.1.104" });
    const owner = await signIn(fixture.worker, "accounts-free-room@example.com");
    // The scans of 2026-10-20: the primary had 26 tunnels free and 1,878
    // dormant endpoints; mausbot.si had 770 tunnels free, 207 dormant
    // endpoints, and every record of its Free zone used.
    const scans = async (primaryTunnels: number) => {
      await setSnapshot(PRIMARY_ACCOUNT, { dns_record_count: 995, dormant_endpoints: 1878, tunnel_count: primaryTunnels });
      await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 200, dormant_endpoints: 207, tunnel_count: 230 });
    };
    await scans(974);
    fixture.second.providerErrors.set("create_dns", 81_045);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const placed = await provisionIn(fixture, owner.token, "accounts-free-room", { appVersion: "0.1.120" });
    expect(placed.response.status).toBe(200);
    expect(await endpointState(placed.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT, status: "ready" });
    expect(fixture.second.calls).toEqual([]);

    // With no room anywhere the primary is tried, and only its own refusal
    // answers; the full zone is never tried.
    await scans(1000);
    fixture.first.tunnelTotalCount = 1000;
    fixture.first.rateLimited.add("create_tunnel");
    const refused = await provisionIn(fixture, owner.token, "accounts-free-room-full", { appVersion: "0.1.120" });
    expect(refused.response.status).toBe(503);
    await expect(refused.response.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(refused.id)).toMatchObject({
      last_error_code: "cf_tunnel_quota",
      provider_account: PRIMARY_ACCOUNT,
      status: "error",
    });
    expect(fixture.second.calls).toEqual([]);
    expect(fixture.violations).toEqual([]);
  });

  it("scans, reclaims, and alerts per account, matching tunnels only to rows of their own account", async () => {
    const fixture = twoAccounts({ tunnelLimit: 10 });
    const owner = await signIn(fixture.worker, "accounts-scan@example.com");
    await primaryRefusing();
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 0 });
    const idle = await provisionIn(fixture, owner.token, "accounts-scan-idle");
    expect(idle.response.status).toBe(200);
    const state = await endpointState(idle.id);
    expect(state.provider_account).toBe(SECOND_ACCOUNT_ID);
    const tunnel = fixture.second.tunnels.get(state.tunnel_name);
    if (!tunnel) throw new Error("second account tunnel missing");
    await quiet(idle.id, 30 * DAY_MS);
    neverRan(tunnel, 30);
    // A tunnel of the same name in the other account is not this endpoint's.
    const impostor = { id: "70000000-0000-4000-8000-000000000077", name: state.tunnel_name };
    fixture.first.tunnels.set(impostor.name, impostor);
    neverRan(impostor, 90);
    fixture.first.tunnelTotalCount = 950;
    fixture.second.tunnelTotalCount = 9;
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(fixture.worker, fixture.vars);

    expect(await endpointState(idle.id)).toMatchObject({
      provider_account: SECOND_ACCOUNT_ID,
      status: "deleted",
      tunnel_id: null,
    });
    expect(fixture.second.tunnels.has(state.tunnel_name)).toBe(false);
    expect(fixture.second.dns.has(state.hostname)).toBe(false);
    expect(deleteURLs(fixture.second)).toHaveLength(2);
    expect(deleteURLs(fixture.first)).toEqual([]);
    expect(fixture.first.tunnels.get(impostor.name)?.id).toBe(impostor.id);
    expect(loggedJSON(logged, "managed endpoint tunnel scan")).toEqual([
      expect.objectContaining({ hostSuffix: HOST_SUFFIX, managed: 1, marked: 0, tunnelCount: 950, unmatched: 1 }),
      expect.objectContaining({ hostSuffix: SECOND_SUFFIX, managed: 1, marked: 1, tunnelCount: 9, unmatched: 0 }),
    ]);
    const snapshots = await env.DB.prepare(
      "SELECT provider_account, tunnel_count FROM managed_endpoint_account_capacity ORDER BY provider_account",
    ).all();
    expect(snapshots.results).toEqual([
      { provider_account: PRIMARY_ACCOUNT, tunnel_count: 950 },
      { provider_account: SECOND_ACCOUNT_ID, tunnel_count: 8 },
    ]);
    expect(loggedJSON(errors, "managed endpoint capacity high")).toEqual([
      expect.objectContaining({ hostSuffix: HOST_SUFFIX, limit: 1000, resource: "tunnels", used: 950 }),
      expect.objectContaining({ hostSuffix: SECOND_SUFFIX, limit: 10, resource: "tunnels", used: 9 }),
    ]);
    expect(loggedJSON(errors, "managed endpoint pool capacity high")).toEqual([{
      message: "managed endpoint pool capacity high",
      alert: "managed_endpoint_pool_capacity",
      requestId: expect.any(String),
      status: "high",
      accounts: [
        { hostSuffix: HOST_SUFFIX, newEndpoints: true, status: "full" },
        { hostSuffix: SECOND_SUFFIX, newEndpoints: true, status: "high" },
      ],
    }]);
    expect(fixture.violations).toEqual([]);
  });

  it("deletes in the endpoint's own account and zone, and a 429 stops only that account's cleanup", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-delete@example.com");
    await primaryRefusing();
    const removed = await provisionIn(fixture, owner.token, "accounts-delete-owner");
    const revoked = await provisionIn(fixture, owner.token, "accounts-delete-revoked");
    for (const each of [removed, revoked]) {
      expect(await endpointState(each.id)).toMatchObject({ provider_account: SECOND_ACCOUNT_ID, status: "ready" });
    }

    expect((await call(fixture.worker, ENDPOINT_PATH, {
      env: fixture.env,
      method: "DELETE",
      token: removed.credential,
    })).status).toBe(204);
    expect((await call(fixture.worker, `/v1/installations/${revoked.id}`, {
      env: fixture.env,
      method: "DELETE",
      token: owner.token,
    })).status).toBe(204);
    for (const each of [removed, revoked]) {
      expect(await endpointState(each.id)).toMatchObject({ dns_record_id: null, status: "deleted", tunnel_id: null });
    }
    expect(fixture.second.tunnels.size).toBe(0);
    expect(fixture.second.dns.size).toBe(0);
    expect(deleteURLs(fixture.second)).toHaveLength(4);
    expect(fixture.first.calls).toEqual([]);

    const base = Date.now() - 60_000;
    for (let index = 0; index < 6; index += 1) {
      const opaque = (prefix: number) => (prefix + index).toString(16).padStart(32, "0");
      await orphanIn(fixture.first, PRIMARY_ACCOUNT, HOST_SUFFIX, opaque(0xa0), base + index);
      await orphanIn(fixture.second, SECOND_ACCOUNT_ID, SECOND_SUFFIX, opaque(0xb0), base + 10 + index);
    }
    fixture.first.rateLimited.add("list_tunnels");
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(fixture.worker, fixture.vars);

    const outcome = await env.DB.prepare(
      `SELECT provider_account, status, COUNT(*) AS count, SUM(cleanup_attempts) AS attempts
         FROM installation_endpoints WHERE installation_id LIKE 'orphan-%'
        GROUP BY provider_account, status ORDER BY provider_account, status`,
    ).all();
    // Five rows were already under way when the first 429 came back; the
    // sixth was never started.
    expect(outcome.results).toEqual([
      { attempts: 5, count: 6, provider_account: PRIMARY_ACCOUNT, status: "deleting" },
      { attempts: 6, count: 6, provider_account: SECOND_ACCOUNT_ID, status: "deleted" },
    ]);
    expect(loggedJSON(logged, "managed endpoint cleanup sweep")[0]).toMatchObject({ deleted: 6, rateLimited: true });
    expect(fixture.violations).toEqual([]);
  });

  it("leaves an endpoint of an unconfigured account untouched and reports how many there are", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "accounts-unknown@example.com");
    const installation = await createInstallation(worker, owner.token, "accounts-unknown");
    const retired = "9".repeat(32);
    const opaque = "7".repeat(32);
    const tunnelId = "80000000-0000-4000-8000-000000000088";
    const now = Date.now();
    // Created in an account that has since been removed from the configuration.
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, provider_account, hostname, tunnel_name, tunnel_id, dns_record_id,
         status, last_reconciled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'dns-retired', 'ready', ?, ?, ?)`,
    ).bind(installation.installation.id, retired, `c-${opaque}.retired.example`, `omb-c-${opaque}`, tunnelId, now, now, now).run();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const provisioned = await call(worker, ENDPOINT_PATH, { method: "POST", token: installation.credential });
    expect(provisioned.status).toBe(502);
    await expect(provisioned.json()).resolves.toEqual({ error: "endpoint_unavailable" });
    expect(loggedJSON(errors, "managed endpoint reconcile failed")).toEqual([
      expect.objectContaining({ errorCode: "endpoint_account_unavailable" }),
    ]);
    const deleted = await call(worker, ENDPOINT_PATH, { method: "DELETE", token: installation.credential });
    expect(deleted.status).toBe(503);
    await expect(deleted.json()).resolves.toEqual({ error: "endpoint_cleanup_pending" });
    expect(await endpointState(installation.installation.id)).toMatchObject({
      dns_record_id: "dns-retired",
      last_error_code: "endpoint_account_unavailable",
      provider_account: retired,
      status: "deleting",
      tunnel_id: tunnelId,
    });
    expect(cloudflare.calls).toEqual([]);

    // Requested earlier and past its backoff, the row would come first.
    await env.DB.prepare(
      "UPDATE installation_endpoints SET delete_requested_at = ?, last_cleanup_attempt_at = ? WHERE installation_id = ?",
    ).bind(now - 60_000, now - DAY_MS, installation.installation.id).run();
    const orphan = await orphanIn(cloudflare, PRIMARY_ACCOUNT, HOST_SUFFIX, "8".repeat(32), now + 1);
    errors.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScheduledCleanup(worker, { OMB_CLEANUP_SWEEP_LIMIT: "1" });
    expect(await endpointState(orphan.installationId)).toMatchObject({ status: "deleted" });
    expect(await endpointState(installation.installation.id)).toMatchObject({
      last_error_code: "endpoint_account_unavailable",
      status: "deleting",
    });
    const alerts = loggedJSON(errors, "managed endpoints in an unconfigured account");
    expect(alerts).toEqual([{
      message: "managed endpoints in an unconfigured account",
      alert: "managed_endpoint_account_unconfigured",
      requestId: expect.any(String),
      endpoints: 1,
    }]);
    expect(cloudflare.calls.some((entry) => entry.url.includes(retired) || entry.url.includes(tunnelId))).toBe(false);
  });

  it("ignores a bad account entry with a redacted alert and keeps the rest working", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const vars = {
      CLOUDFLARE_ENDPOINT_ACCOUNTS: JSON.stringify([{
        accountId: SECOND_ACCOUNT_ID,
        zoneId: SECOND_ZONE_ID,
        companionHostSuffix: SECOND_SUFFIX,
        apiTokenSecret: "BETTER_AUTH_SECRET",
      }]),
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await runScheduledCleanup(worker, vars);
    const alerts = loggedJSON(errors, "managed endpoint account configuration ignored");
    expect(alerts).toEqual([{
      message: "managed endpoint account configuration ignored",
      alert: "managed_endpoint_account_config",
      requestId: expect.any(String),
      issues: ["entry_1_shape"],
    }]);
    expect(errors.mock.calls.flat().join(" ")).not.toContain(env.BETTER_AUTH_SECRET);
    expect(cloudflare.calls.every((entry) => entry.authorization === `Bearer ${env.CLOUDFLARE_API_TOKEN}`)).toBe(true);
    const health = await call(worker, "/healthz", { env: { ...env, ...vars } as unknown as Env });
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toMatchObject({ ok: true, capacity: { tunnels: { limit: 1000 } } });
  });

  it("reports the pool and each account in /healthz without account or zone IDs", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200 });
    const now = Date.now();
    await setSnapshot(PRIMARY_ACCOUNT, { checked_at: now - 60_000, dns_record_count: 400, tunnel_count: 1000 });
    await setSnapshot(SECOND_ACCOUNT_ID, { checked_at: now - 120_000, dns_record_count: 12, tunnel_count: 10 });

    const response = await call(fixture.worker, "/healthz", { env: fixture.env });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      ok: true,
      service: "openmausbot-control-plane",
      capacity: {
        status: "ok",
        checkedAt: now - 120_000,
        tunnels: { used: 1010, limit: 2000 },
        dnsRecords: { used: 412, limit: 3700 },
        providerRejectedAt: null,
        reclaim: { mode: "on", pending: 0 },
        accounts: [
          {
            hostSuffix: HOST_SUFFIX,
            newEndpoints: true,
            status: "full",
            checkedAt: now - 60_000,
            tunnels: { used: 1000, limit: 1000 },
            dnsRecords: { used: 400, limit: 3500 },
            providerRejectedAt: null,
            reclaimPending: 0,
          },
          {
            hostSuffix: SECOND_SUFFIX,
            newEndpoints: true,
            status: "ok",
            checkedAt: now - 120_000,
            tunnels: { used: 10, limit: 1000 },
            dnsRecords: { used: 12, limit: 200 },
            providerRejectedAt: null,
            reclaimPending: 0,
          },
        ],
      },
      relayAdoption: { e2eDevices: 0, legacyDevices: 0, installs: 0 },
      tunnelRelease: {
        relayProven: { percent: 0, days: 3, eligible: 0 },
        legacyPhoneCutoff: { percent: 0, eligible: 0 },
        minAppVersion: { on: false, eligible: 0 },
      },
    });
    for (const secret of [
      PRIMARY_ACCOUNT,
      env.CLOUDFLARE_ZONE_ID,
      SECOND_ACCOUNT_ID,
      SECOND_ZONE_ID,
      env.CLOUDFLARE_API_TOKEN,
      SECOND_TOKEN,
    ]) {
      expect(text).not.toContain(secret);
    }

    await setSnapshot(PRIMARY_ACCOUNT, { capacity_rejected_at: now - 1_000, capacity_rejected_code: "cf_tunnel_quota", tunnel_count: 1000 });
    await setSnapshot(SECOND_ACCOUNT_ID, { capacity_rejected_at: now - 2_000, capacity_rejected_code: "cf_api_81045", tunnel_count: 200 });
    await forgetCachedCapacity(readConfig(fixture.env));
    const refusing = await (await call(fixture.worker, "/healthz", { env: fixture.env })).json<{
      capacity: { providerRejectedAt: number | null; status: string };
    }>();
    expect(refusing.capacity).toMatchObject({ providerRejectedAt: now - 1_000, status: "full" });
  });

  it("leaves a closed account out of the pool, so a full primary pages, and keeps its endpoints working", async () => {
    const fixture = twoAccounts({ dnsRecordLimit: 200, newEndpoints: false });
    const owner = await signIn(fixture.worker, "accounts-closed@example.com");
    const kept = await createInstallation(fixture.worker, owner.token, "accounts-closed-kept");
    const opaque = "c".repeat(32);
    const hostname = `c-${opaque}.${SECOND_SUFFIX}`;
    const tunnel: FakeTunnel = { id: "b0000000-0000-4000-8000-0000000000cc", name: `omb-c-${opaque}` };
    fixture.second.tunnels.set(tunnel.name, tunnel);
    fixture.second.dns.set(hostname, {
      content: `${tunnel.id}.cfargotunnel.com`,
      id: "dns-closed-kept",
      name: hostname,
      proxied: true,
      type: "CNAME",
    });
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO installation_endpoints
        (installation_id, provider_account, hostname, tunnel_name, tunnel_id, dns_record_id,
         status, last_reconciled_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'dns-closed-kept', 'ready', ?, ?, ?)`,
    ).bind(kept.installation.id, SECOND_ACCOUNT_ID, hostname, tunnel.name, tunnel.id, now, now, now).run();
    // The primary is full and refusing; the closed account has room.
    await primaryRefusing();
    await setSnapshot(SECOND_ACCOUNT_ID, { dns_record_count: 120, tunnel_count: 10 });
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const refused = await provisionIn(fixture, owner.token, "accounts-closed-new", { appVersion: "0.1.104" });
    expect(refused.response.status).toBe(503);
    await expect(refused.response.json()).resolves.toEqual({ error: "endpoint_capacity" });
    expect(await endpointState(refused.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    expect(fixture.second.calls).toEqual([]);

    const renewed = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: kept.credential });
    expect(renewed.status).toBe(200);
    await expect(renewed.json()).resolves.toMatchObject({ endpoint: { hostname } });
    expect(await endpointState(kept.installation.id)).toMatchObject({ provider_account: SECOND_ACCOUNT_ID, tunnel_id: tunnel.id });

    const health = await (await call(fixture.worker, "/healthz", { env: fixture.env })).json<{ capacity: unknown }>();
    expect(health.capacity).toMatchObject({
      status: "full",
      tunnels: { used: 1000, limit: 1000 },
      dnsRecords: { limit: 3500 },
      providerRejectedAt: expect.any(Number),
      accounts: [
        expect.objectContaining({ hostSuffix: HOST_SUFFIX, newEndpoints: true, status: "full" }),
        expect.objectContaining({ hostSuffix: SECOND_SUFFIX, newEndpoints: false, status: "ok" }),
      ],
    });

    fixture.first.tunnelTotalCount = 1000;
    fixture.second.tunnelTotalCount = 10;
    await runScheduledCleanup(fixture.worker, fixture.vars);
    expect(loggedJSON(errors, "managed endpoint pool capacity high")).toEqual([expect.objectContaining({
      alert: "managed_endpoint_pool_capacity",
      status: "full",
      accounts: [
        { hostSuffix: HOST_SUFFIX, newEndpoints: true, status: "full" },
        { hostSuffix: SECOND_SUFFIX, newEndpoints: false, status: "ok" },
      ],
    })]);
    expect(fixture.violations).toEqual([]);
  });

  it("takes an account whose token Cloudflare refuses out of the ranking, moves its new endpoint, and pages", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-token@example.com");
    // The second account has the most room, but its token may only read tunnels.
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 900 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 10 });
    fixture.second.forbidden.add("create_tunnel");
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const moved = await provisionIn(fixture, owner.token, "accounts-token");
    expect(moved.response.status).toBe(200);
    const state = await endpointState(moved.id);
    expect(state).toMatchObject({ provider_account: PRIMARY_ACCOUNT, status: "ready" });
    expect(state.hostname.endsWith(`.${HOST_SUFFIX}`)).toBe(true);
    expect(fixture.second.tunnels.size).toBe(0);
    expect(loggedJSON(logged, "managed endpoint relocated")).toEqual([
      expect.objectContaining({ from: SECOND_SUFFIX, to: HOST_SUFFIX }),
    ]);
    expect(loggedJSON(errors, "managed endpoint account token refused")).toEqual([{
      message: "managed endpoint account token refused",
      alert: "managed_endpoint_account_refused",
      requestId: expect.any(String),
      hostSuffix: SECOND_SUFFIX,
      errorCode: "cf_api_10000",
    }]);
    expect(await env.DB.prepare(
      `SELECT capacity_rejected_at, capacity_rejected_code
         FROM managed_endpoint_account_capacity WHERE provider_account = ?`,
    ).bind(SECOND_ACCOUNT_ID).first()).toEqual({
      capacity_rejected_at: expect.any(Number),
      capacity_rejected_code: "cf_api_10000",
    });

    const callsBefore = fixture.second.calls.length;
    const next = await provisionIn(fixture, owner.token, "accounts-token-next");
    expect(next.response.status).toBe(200);
    expect(await endpointState(next.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT });
    expect(fixture.second.calls).toHaveLength(callsBefore);
    expect(fixture.violations).toEqual([]);
  });

  it("closes an account whose token may not write DNS, answering its waiting endpoints as unavailable", async () => {
    const fixture = twoAccounts();
    const owner = await signIn(fixture.worker, "accounts-dns-token@example.com");
    await setSnapshot(PRIMARY_ACCOUNT, { tunnel_count: 900 });
    await setSnapshot(SECOND_ACCOUNT_ID, { tunnel_count: 10 });
    // An endpoint made there while its token still worked, since reclaimed.
    const away = await provisionIn(fixture, owner.token, "accounts-dns-token-away");
    expect(away.response.status).toBe(200);
    expect(await endpointState(away.id)).toMatchObject({ provider_account: SECOND_ACCOUNT_ID });
    await reclaimedEarlier(fixture.second, away.id);
    fixture.second.forbidden.add("create_dns");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const failed = await provisionIn(fixture, owner.token, "accounts-dns-token");
    expect(failed.response.status).toBe(502);
    await expect(failed.response.json()).resolves.toEqual({ error: "endpoint_unavailable" });
    expect(await endpointState(failed.id)).toMatchObject({
      last_error_code: "cf_api_10000",
      provider_account: SECOND_ACCOUNT_ID,
      status: "error",
      tunnel_id: null,
    });
    expect(fixture.second.tunnels.size).toBe(0);
    expect(await capacityRejectedAt(SECOND_ACCOUNT_ID)).toEqual(expect.any(Number));
    expect(loggedJSON(errors, "managed endpoint account token refused")).toEqual([
      expect.objectContaining({ alert: "managed_endpoint_account_refused", hostSuffix: SECOND_SUFFIX }),
    ]);

    const callsBefore = fixture.second.calls.length;
    const waiting = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: away.credential });
    expect(waiting.status).toBe(502);
    await expect(waiting.json()).resolves.toEqual({ error: "endpoint_unavailable" });
    expect(await endpointState(away.id)).toMatchObject({ provider_account: SECOND_ACCOUNT_ID, status: "deleted" });
    expect(fixture.second.calls).toHaveLength(callsBefore);

    const retried = await call(fixture.worker, ENDPOINT_PATH, { env: fixture.env, method: "POST", token: failed.credential });
    expect(retried.status).toBe(200);
    expect(await endpointState(failed.id)).toMatchObject({ provider_account: PRIMARY_ACCOUNT, status: "ready" });
    expect(fixture.second.calls.slice(callsBefore).map((entry) => entry.method)).toEqual(["GET", "GET"]);
    expect(fixture.violations).toEqual([]);
  });

  it("pages on a refused token with one account and otherwise answers exactly as before", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "single-token@example.com");
    const first = await createInstallation(worker, owner.token, "single-token-first");
    const second = await createInstallation(worker, owner.token, "single-token-second");
    cloudflare.forbidden.add("create_tunnel");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    for (const installation of [first, second]) {
      const callsBefore = cloudflare.calls.length;
      const refused = await call(worker, ENDPOINT_PATH, { method: "POST", token: installation.credential });
      expect(refused.status).toBe(502);
      await expect(refused.json()).resolves.toEqual({ error: "endpoint_unavailable" });
      expect(await endpointState(installation.installation.id)).toMatchObject({
        last_error_code: "cf_api_10000",
        status: "error",
      });
      expect(cloudflare.calls.length).toBeGreaterThan(callsBefore);
    }
    expect(await capacityRejectedAt()).toBeNull();
    expect(loggedJSON(errors, "managed endpoint account token refused")).toEqual([
      expect.objectContaining({ alert: "managed_endpoint_account_refused", errorCode: "cf_api_10000", hostSuffix: HOST_SUFFIX }),
      expect.objectContaining({ alert: "managed_endpoint_account_refused", errorCode: "cf_api_10000", hostSuffix: HOST_SUFFIX }),
    ]);
  });

  it("never acts on a row whose hostname is not one opaque label under its account's suffix, and counts it", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "accounts-renamed@example.com");
    const installation = await createInstallation(worker, owner.token, "accounts-renamed");
    // Rows made under a suffix the primary no longer has: an operator edited
    // COMPANION_HOST_SUFFIX. One is an idle endpoint, one a revoked one.
    const rows = [
      { id: installation.installation.id, opaque: "4".repeat(32), status: "ready", tunnelId: "40000000-0000-4000-8000-000000000044" },
      { id: "orphan-renamed", opaque: "5".repeat(32), status: "deleting", tunnelId: "50000000-0000-4000-8000-000000000055" },
    ];
    const longAgo = Date.now() - 30 * DAY_MS;
    for (const row of rows) {
      const tunnel: FakeTunnel = { id: row.tunnelId, name: `omb-c-${row.opaque}` };
      neverRan(tunnel, 30);
      cloudflare.tunnels.set(tunnel.name, tunnel);
      await env.DB.prepare(
        `INSERT INTO installation_endpoints
          (installation_id, hostname, tunnel_name, tunnel_id, status, last_reconciled_at,
           delete_requested_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        row.id,
        `c-${row.opaque}.old-suffix.example`,
        tunnel.name,
        tunnel.id,
        row.status,
        longAgo,
        row.status === "deleting" ? longAgo : null,
        longAgo,
        longAgo,
      ).run();
    }
    await quiet(installation.installation.id, 30 * DAY_MS);
    const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await runScheduledCleanup(worker);

    expect(await endpointState(installation.installation.id)).toMatchObject({ reclaim_requested_at: null, status: "ready" });
    expect(await env.DB.prepare(
      "SELECT status, cleanup_attempts FROM installation_endpoints WHERE installation_id = 'orphan-renamed'",
    ).first()).toEqual({ cleanup_attempts: 0, status: "deleting" });
    expect(loggedJSON(logged, "managed endpoint tunnel scan")).toEqual([
      expect.objectContaining({ managed: 2, marked: 0, unmatched: 2 }),
    ]);
    expect(cleanupCalls(cloudflare)).toEqual([]);
    expect(loggedJSON(errors, "managed endpoints in an unconfigured account")).toEqual([
      expect.objectContaining({ alert: "managed_endpoint_account_unconfigured", endpoints: 2 }),
    ]);
  });
});

const RELAY_SEED = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** The relay on for every computer, and 0.1.145 the first desktop that uses it. */
function relayVars(extra: Record<string, string> = {}): Record<string, string> {
  return {
    RELAY_TOKEN_SIGNING_KEY: RELAY_SEED,
    RELAY_ROLLOUT_PERCENT: "100",
    RELAY_DISABLED: "0",
    RELAY_CAPABLE_MIN_VERSION: "0.1.145",
    ...extra,
  };
}

const relayEnv = (extra: Record<string, string> = {}) => ({ ...env, ...relayVars(extra) }) as unknown as Env;

/** A computer on `appVersion` that holds a tunnel, made while an old phone needed one. */
async function computerWithTunnel(
  worker: TestWorker,
  cloudflare: FakeCloudflare,
  accountToken: string,
  clientInstanceId: string,
  appVersion = "0.1.151",
) {
  const installation = await createInstallation(worker, accountToken, clientInstanceId, appVersion);
  const response = await call(worker, "/v1/installations/self/endpoint", {
    body: { appVersion, legacyDevices: 1 },
    env: relayEnv(),
    method: "POST",
    token: installation.credential,
  });
  expect(response.status).toBe(200);
  const id = installation.installation.id;
  const state = await endpointState(id);
  expect(cloudflare.tunnels.has(state.tunnel_name)).toBe(true);
  return { appVersion, credential: installation.credential, id, state };
}

type Computer = Awaited<ReturnType<typeof computerWithTunnel>>;

/** The desktop's hourly relay-token request, which carries its phone counts. */
async function reportPhones(worker: TestWorker, computer: Pick<Computer, "appVersion" | "credential">, devices: { e2e: number; legacy: number }, vars = relayVars()) {
  const response = await call(worker, "/v1/installations/self/relay-token", {
    body: { appVersion: computer.appVersion, devices },
    env: { ...env, ...vars } as unknown as Env,
    method: "POST",
    token: computer.credential,
  });
  return response.status;
}

async function clearSince(installationId: string, daysAgo: number): Promise<void> {
  await env.DB.prepare("UPDATE relay_adoption SET legacy_clear_at = ? WHERE installation_id = ?")
    .bind(Date.now() - daysAgo * DAY_MS, installationId).run();
}

const askForTunnel = (worker: TestWorker, computer: Computer, legacyDevices: number, vars = relayVars()) =>
  call(worker, "/v1/installations/self/endpoint", {
    body: { appVersion: computer.appVersion, legacyDevices },
    env: { ...env, ...vars } as unknown as Env,
    method: "POST",
    token: computer.credential,
  });

interface ReleaseHealth {
  legacyPhoneCutoff: { eligible: number; percent: number };
  minAppVersion: { eligible: number; on: boolean };
  relayProven: { days: number; eligible: number; percent: number };
}

async function releaseHealth(worker: TestWorker, vars = relayVars()): Promise<ReleaseHealth> {
  forgetTunnelRelease();
  const health = await call(worker, "/healthz", { env: { ...env, ...vars } as unknown as Env });
  return (await health.json<{ tunnelRelease: ReleaseHealth }>()).tunnelRelease;
}

describe("the relay first, a tunnel only when it cannot serve", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    forgetTunnelRelease();
  });

  it("gives a returning computer with no old phone the relay, and a tunnel back when the relay is off", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "relay-first@example.com");
    const computer = await computerWithTunnel(worker, cloudflare, owner.token, "relay-first");
    expect((await call(worker, "/v1/installations/self/endpoint", { method: "DELETE", token: computer.credential })).status).toBe(204);
    expect(cloudflare.tunnels.size).toBe(0);

    const creates = () => cloudflare.calls.filter((entry) => entry.method === "POST" && entry.url.endsWith("/cfd_tunnel")).length;
    const before = creates();
    const refused = await askForTunnel(worker, computer, 0);
    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toEqual({ error: "relay_capable" });
    expect(creates()).toBe(before);

    // An old phone still gets one, and so does everyone when the relay is switched off.
    for (const vars of [relayVars({ RELAY_DISABLED: "1" }), relayVars({ RELAY_ROLLOUT_PERCENT: "0" })]) {
      const fallback = await askForTunnel(worker, computer, 0, vars);
      expect(fallback.status).toBe(200);
      const body = await fallback.json<{ endpoint: { url: string } }>();
      expect(body.endpoint.url).toBe(`https://${computer.state.hostname}`);
      expect((await call(worker, "/v1/installations/self/endpoint", { method: "DELETE", token: computer.credential })).status).toBe(204);
    }
    expect((await askForTunnel(worker, computer, 1)).status).toBe(200);
  });

  it("never fails a computer that reads the reason at the tunnel limit, and keeps earlier desktops on the 503 they retry from", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "relay-cap@example.com");
    const reads = await createInstallation(worker, owner.token, "relay-cap-reads", "0.1.152");
    const current = await createInstallation(worker, owner.token, "relay-cap-current", "0.1.151");
    const older = await createInstallation(worker, owner.token, "relay-cap-older", "0.1.140");
    cloudflare.providerErrors.set("create_tunnel", 1_045);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const named = { TUNNEL_REASON_MIN_VERSION: "0.1.152" };
    const ask = (credential: string, appVersion: string, legacyDevices: number, vars = relayVars(named)) => call(worker, "/v1/installations/self/endpoint", {
      body: { appVersion, legacyDevices },
      env: { ...env, ...vars } as unknown as Env,
      method: "POST",
      token: credential,
    });

    // Cloudflare refuses the first; the second is answered from the refusal gate. Both pair over the relay.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const full = await ask(reads.credential, "0.1.152", 2);
      expect(full.status).toBe(409);
      await expect(full.json()).resolves.toEqual({ error: "relay_capable", tunnel: "full" });
    }
    // A release that would take the 409 as "done" and stop retrying, and one from before the relay: the 503.
    for (const [credential, appVersion] of [[current.credential, "0.1.151"], [older.credential, "0.1.140"]] as const) {
      const full = await ask(credential, appVersion, 2);
      expect(full.status).toBe(503);
      expect(full.headers.get("retry-after")).toBe("600");
      await expect(full.json()).resolves.toEqual({ error: "endpoint_capacity" });
    }
    // With no old phone nothing is waited for, whatever the release.
    expect((await ask(current.credential, "0.1.151", 0)).status).toBe(409);
    // Until the release is named, and with the relay off, the limit is the answer.
    for (const vars of [relayVars(), relayVars({ ...named, RELAY_DISABLED: "1" })]) {
      const full = await ask(reads.credential, "0.1.152", 2, vars);
      expect(full.status).toBe(503);
      await expect(full.json()).resolves.toEqual({ error: "endpoint_capacity" });
    }
  });
});

describe("releasing tunnels the relay has replaced", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    forgetTunnelRelease();
  });

  it("releases a tunnel once every phone has been on the encrypted connection for the wait, and keeps one an old phone uses", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "release@example.com");
    const proven = await computerWithTunnel(worker, cloudflare, owner.token, "release-proven");
    const oldPhone = await computerWithTunnel(worker, cloudflare, owner.token, "release-old-phone");
    const recent = await computerWithTunnel(worker, cloudflare, owner.token, "release-recent");
    const noPhones = await computerWithTunnel(worker, cloudflare, owner.token, "release-no-phones");
    const silent = await computerWithTunnel(worker, cloudflare, owner.token, "release-silent");
    expect(await reportPhones(worker, proven, { e2e: 2, legacy: 0 })).toBe(200);
    expect(await reportPhones(worker, oldPhone, { e2e: 1, legacy: 1 })).toBe(200);
    expect(await reportPhones(worker, recent, { e2e: 1, legacy: 0 })).toBe(200);
    expect(await reportPhones(worker, noPhones, { e2e: 0, legacy: 0 })).toBe(200);
    await clearSince(proven.id, 4);
    await clearSince(oldPhone.id, 4);
    await clearSince(recent.id, 1);
    await clearSince(noPhones.id, 4);
    // An old phone on its own computer keeps the wait from starting at all.
    const waiting = await env.DB.prepare("SELECT legacy_clear_at FROM relay_adoption WHERE installation_id = ?")
      .bind(oldPhone.id).first<{ legacy_clear_at: number | null }>();
    expect(waiting?.legacy_clear_at).not.toBeNull();
    expect(await reportPhones(worker, oldPhone, { e2e: 1, legacy: 1 })).toBe(200);
    expect(await env.DB.prepare("SELECT legacy_clear_at FROM relay_adoption WHERE installation_id = ?").bind(oldPhone.id).first())
      .toEqual({ legacy_clear_at: null });

    // Off by default: nothing is marked, and /healthz says what the switch would clear.
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScheduledCleanup(worker, relayVars());
    expect(cloudflare.tunnels.size).toBe(5);
    expect(await releaseHealth(worker)).toEqual({
      relayProven: { percent: 0, days: 3, eligible: 1 },
      legacyPhoneCutoff: { percent: 0, eligible: 3 },
      minAppVersion: { on: false, eligible: 0 },
    });

    await runScheduledCleanup(worker, relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: "100" }));
    expect(await endpointState(proven.id)).toMatchObject({ status: "deleted", tunnel_id: null, dns_record_id: null });
    expect(cloudflare.tunnels.has(proven.state.tunnel_name)).toBe(false);
    for (const kept of [oldPhone, recent, noPhones, silent]) {
      expect(await endpointState(kept.id)).toMatchObject({ status: "ready", tunnel_id: kept.state.tunnel_id });
    }

    // Still on the relay: no tunnel. An old phone paired later, or the relay failing, brings the same address back.
    expect((await askForTunnel(worker, proven, 0)).status).toBe(409);
    const back = await askForTunnel(worker, proven, 0, relayVars({ RELAY_DISABLED: "1" }));
    expect(back.status).toBe(200);
    expect((await back.json<{ endpoint: { url: string } }>()).endpoint.url).toBe(`https://${proven.state.hostname}`);
  });

  it("releases only inside the percentage, by the computer's stable place in the rollout", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "release-percent@example.com");
    const computer = await computerWithTunnel(worker, cloudflare, owner.token, "release-percent");
    expect(await reportPhones(worker, computer, { e2e: 1, legacy: 0 })).toBe(200);
    await clearSince(computer.id, 5);
    const host = await env.DB.prepare("SELECT relay_host_id FROM installations WHERE id = ?").bind(computer.id).first<{ relay_host_id: string }>();
    const bytes = Uint8Array.from(atob(host!.relay_host_id.replace(/-/g, "+").replace(/_/g, "/") + "=="), (char) => char.charCodeAt(0));
    const bucket = await rolloutBucket(bytes);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    if (bucket > 0) {
      await runScheduledCleanup(worker, relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: String(bucket) }));
      expect((await endpointState(computer.id)).status).toBe("ready");
    }
    // The relay switched off, or the wait made longer than it has lasted: kept.
    await runScheduledCleanup(worker, relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: "100", RELAY_DISABLED: "1" }));
    await runScheduledCleanup(worker, relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: "100", RELAY_TUNNEL_RELEASE_DAYS: "7" }));
    expect((await endpointState(computer.id)).status).toBe("ready");
    await runScheduledCleanup(worker, relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: String(bucket + 1) }));
    expect((await endpointState(computer.id)).status).toBe("deleted");
  });

  it("stops marking while the cleanup sweep is failing, so no queue of rows their owners cannot take back builds up", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "release-backlog@example.com");
    const computers: Computer[] = [];
    for (const name of ["a", "b", "c"]) {
      const computer = await computerWithTunnel(worker, cloudflare, owner.token, `release-backlog-${name}`);
      expect(await reportPhones(worker, computer, { e2e: 1, legacy: 0 })).toBe(200);
      await clearSince(computer.id, 5);
      computers.push(computer);
    }
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    cloudflare.failures.add("delete_tunnel");
    const vars = relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: "100", OMB_CLEANUP_SWEEP_LIMIT: "2" });
    const deleting = async () => (await Promise.all(computers.map((each) => endpointState(each.id)))).filter((state) => state.status === "deleting").length;

    await runScheduledCleanup(worker, vars);
    expect(await deleting()).toBe(2);
    for (let run = 0; run < 3; run += 1) await runScheduledCleanup(worker, vars);
    expect(await deleting()).toBe(2);

    // Cleanup works again: the queue drains (after its backoff), and marking resumes.
    cloudflare.failures.delete("delete_tunnel");
    await env.DB.prepare("UPDATE installation_endpoints SET last_cleanup_attempt_at = 0 WHERE status = 'deleting'").run();
    await runScheduledCleanup(worker, vars);
    await runScheduledCleanup(worker, vars);
    expect((await Promise.all(computers.map((each) => endpointState(each.id)))).map((state) => state.status)).toEqual(["deleted", "deleted", "deleted"]);
  });

  it("keeps the tunnel of a computer whose relay token has gone stale", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "release-stale@example.com");
    const computer = await computerWithTunnel(worker, cloudflare, owner.token, "release-stale");
    expect(await reportPhones(worker, computer, { e2e: 1, legacy: 0 })).toBe(200);
    await clearSince(computer.id, 9);
    const stale = Date.now() - 3 * DAY_MS;
    await env.DB.prepare("UPDATE relay_adoption SET token_at = ?1, updated_at = ?1 WHERE installation_id = ?2").bind(stale, computer.id).run();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runScheduledCleanup(worker, relayVars({ RELAY_TUNNEL_RELEASE_PERCENT: "100" }));
    expect((await endpointState(computer.id)).status).toBe("ready");
  });
});

describe("the cutoffs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    forgetTunnelRelease();
  });

  it("ends tunnels for old phone apps on computers the relay serves, by percentage, and not while the relay is off", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "cutoff-phones@example.com");
    const withOldPhone = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-old-phone");
    const olderDesktop = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-older-desktop", "0.1.140");
    expect(await reportPhones(worker, withOldPhone, { e2e: 0, legacy: 2 })).toBe(200);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const on = { TUNNEL_LEGACY_PHONE_CUTOFF_PERCENT: "100" };

    // A relay outage: the switch that turns the relay off also stops the cutoff.
    await runScheduledCleanup(worker, relayVars({ ...on, RELAY_DISABLED: "1" }));
    expect((await endpointState(withOldPhone.id)).status).toBe("ready");
    expect((await askForTunnel(worker, withOldPhone, 2, relayVars({ ...on, RELAY_DISABLED: "1" }))).status).toBe(200);

    const retired = await askForTunnel(worker, withOldPhone, 2, relayVars(on));
    expect(retired.status).toBe(409);
    await expect(retired.json()).resolves.toEqual({ error: "relay_capable", tunnel: "retired" });
    await runScheduledCleanup(worker, relayVars(on));
    expect(await endpointState(withOldPhone.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(cloudflare.tunnels.has(withOldPhone.state.tunnel_name)).toBe(false);

    // A current desktop the relay has never carried (no token) keeps a tunnel that works, on Retry and in the cron.
    const neverOnRelay = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-never-on-relay");
    const kept = await askForTunnel(worker, neverOnRelay, 1, relayVars(on));
    expect(kept.status).toBe(200);
    await runScheduledCleanup(worker, relayVars(on));
    expect((await endpointState(neverOnRelay.id)).status).toBe("ready");
    // Its token gone stale reads the same.
    expect(await reportPhones(worker, neverOnRelay, { e2e: 0, legacy: 1 })).toBe(200);
    await env.DB.prepare("UPDATE relay_adoption SET token_at = ? WHERE installation_id = ?").bind(Date.now() - 3 * DAY_MS, neverOnRelay.id).run();
    expect((await askForTunnel(worker, neverOnRelay, 1, relayVars(on))).status).toBe(200);
    await runScheduledCleanup(worker, relayVars(on));
    expect((await endpointState(neverOnRelay.id)).status).toBe("ready");

    // The rollout lowered below a computer: the cron leaves the tunnel provisioning would hand back, so nothing loops.
    const rolledBack = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-rolled-back");
    expect(await reportPhones(worker, rolledBack, { e2e: 0, legacy: 1 })).toBe(200);
    const lowered = relayVars({ ...on, RELAY_ROLLOUT_PERCENT: "0" });
    for (let round = 0; round < 2; round += 1) {
      await runScheduledCleanup(worker, lowered);
      expect((await endpointState(rolledBack.id)).status).toBe("ready");
      expect((await askForTunnel(worker, rolledBack, 1, lowered)).status).toBe(200);
    }
    const deletesBefore = deleteURLs(cloudflare).length;
    await runScheduledCleanup(worker, lowered);
    expect(deleteURLs(cloudflare).length).toBe(deletesBefore);
    // Admitted by name it is on the relay again, and inside the cutoff.
    await runScheduledCleanup(worker, relayVars({ ...on, RELAY_ROLLOUT_PERCENT: "0", RELAY_ALLOW_INSTALLATIONS: rolledBack.id }));
    expect((await endpointState(rolledBack.id)).status).toBe("deleted");

    // A desktop from before the relay cannot use it, so this switch leaves it alone.
    expect((await endpointState(olderDesktop.id)).status).toBe("ready");
    expect((await askForTunnel(worker, olderDesktop, 2, relayVars(on))).status).toBe(200);

    // Outside the percentage the old phone keeps its tunnel.
    const outside = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-outside");
    expect(await reportPhones(worker, outside, { e2e: 0, legacy: 1 })).toBe(200);
    const host = await env.DB.prepare("SELECT relay_host_id FROM installations WHERE id = ?").bind(outside.id).first<{ relay_host_id: string }>();
    const bucket = await rolloutBucket(Uint8Array.from(atob(host!.relay_host_id.replace(/-/g, "+").replace(/_/g, "/") + "=="), (char) => char.charCodeAt(0)));
    if (bucket > 0) {
      const partly = { TUNNEL_LEGACY_PHONE_CUTOFF_PERCENT: String(bucket) };
      await runScheduledCleanup(worker, relayVars(partly));
      expect((await endpointState(outside.id)).status).toBe("ready");
      expect((await askForTunnel(worker, outside, 1, relayVars(partly))).status).toBe(200);
    }
  });

  it("ends tunnels for desktops below the minimum version with 426 update_required", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "cutoff-version@example.com");
    const old = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-version-old", "0.1.140");
    const current = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-version-current");
    const unknown = await provisioned(worker, cloudflare, owner.token, "cutoff-version-unknown");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect((await releaseHealth(worker)).minAppVersion).toEqual({ on: false, eligible: 2 });

    const minimum = relayVars({ TUNNEL_MIN_APP_VERSION: "0.1.145" });
    expect((await releaseHealth(worker, minimum)).minAppVersion).toEqual({ on: true, eligible: 2 });
    const refused = await askForTunnel(worker, old, 1, minimum);
    expect(refused.status).toBe(426);
    await expect(refused.json()).resolves.toEqual({ error: "update_required" });
    await runScheduledCleanup(worker, minimum);
    expect((await endpointState(old.id)).status).toBe("deleted");
    expect((await endpointState(unknown.id)).status).toBe("deleted");
    expect((await endpointState(current.id)).status).toBe("ready");
    expect((await askForTunnel(worker, current, 1, minimum)).status).toBe(200);

    // A computer that has not called for days may have updated since: its stored release proves nothing.
    const away = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-version-away", "0.1.140");
    await env.DB.prepare("UPDATE installations SET last_seen_at = ? WHERE id = ?").bind(Date.now() - 3 * DAY_MS, away.id).run();
    expect((await releaseHealth(worker, minimum)).minAppVersion).toEqual({ on: true, eligible: 0 });
    await runScheduledCleanup(worker, minimum);
    expect((await endpointState(away.id)).status).toBe("ready");

    // A desktop that updated itself while its tunnel kept working says so with its hourly relay token.
    const selfUpdated = await computerWithTunnel(worker, cloudflare, owner.token, "cutoff-version-updated", "0.1.140");
    expect(await reportPhones(worker, { ...selfUpdated, appVersion: "0.1.151" }, { e2e: 0, legacy: 1 })).toBe(200);
    expect(await env.DB.prepare("SELECT app_version FROM installations WHERE id = ?").bind(selfUpdated.id).first())
      .toEqual({ app_version: "0.1.151" });
    await runScheduledCleanup(worker, minimum);
    expect((await endpointState(selfUpdated.id)).status).toBe("ready");

    // Updated: the same address comes back.
    const updated = await askForTunnel(worker, { ...old, appVersion: "0.1.151" }, 1, minimum);
    expect(updated.status).toBe(200);
    expect((await updated.json<{ endpoint: { url: string } }>()).endpoint.url).toBe(`https://${old.state.hostname}`);
  });
});

describe("the idle reclaim dry run", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("counts what a shorter offline period would reclaim, on /healthz, without reclaiming it", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "reclaim-preview@example.com");
    const twoDays = await provisioned(worker, cloudflare, owner.token, "preview-two-days");
    const online = await provisioned(worker, cloudflare, owner.token, "preview-online");
    offlineFor(twoDays.tunnel, 2);
    await quiet(twoDays.id, 2 * DAY_MS);
    connected(online.tunnel);
    await quiet(online.id, 2 * DAY_MS);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const reclaim = async (vars: Record<string, string>) => {
      await forgetCachedCapacity(readConfig(env));
      const health = await call(worker, "/healthz", { env: { ...env, ...vars } as unknown as Env });
      return (await health.json<{ capacity: { reclaim: Record<string, unknown> } }>()).capacity.reclaim;
    };

    const live = { OMB_TUNNEL_OFFLINE_RECLAIM_DAYS: "3" };
    await runScheduledCleanup(worker, live);
    expect(await reclaim(live)).toEqual({ mode: "on", pending: 0 });

    const preview = { ...live, OMB_TUNNEL_RECLAIM_PREVIEW_DAYS: "1" };
    await runScheduledCleanup(worker, preview);
    expect(await reclaim(preview)).toEqual({ mode: "on", pending: 0, preview: { offlineDays: 1, eligible: 1 } });
    expect((await endpointState(twoDays.id)).status).toBe("ready");
    expect(cloudflare.tunnels.size).toBe(2);

    // Another threshold has no finished pass yet; the live threshold itself still reclaims.
    expect(await reclaim({ ...live, OMB_TUNNEL_RECLAIM_PREVIEW_DAYS: "2" })).toMatchObject({ preview: { offlineDays: 2, eligible: null } });
    await runScheduledCleanup(worker, { OMB_TUNNEL_OFFLINE_RECLAIM_DAYS: "1" });
    expect((await endpointState(twoDays.id)).status).toBe("deleted");
    expect((await endpointState(online.id)).status).toBe("ready");
  });
});

describe("removing a tunnel whose computer is online", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    forgetTunnelRelease();
  });

  const minimum = (extra: Record<string, string> = {}) => relayVars({ TUNNEL_MIN_APP_VERSION: "0.1.145", ...extra });
  const tunnelOf = (cloudflare: FakeCloudflare, computer: Computer) => {
    const tunnel = cloudflare.tunnels.get(computer.state.tunnel_name);
    if (!tunnel) throw new Error("fake tunnel missing");
    return tunnel;
  };
  const tunnelDeletes = (cloudflare: FakeCloudflare, tunnelId: string) => deleteURLs(cloudflare)
    .filter((url) => new URL(url).pathname.endsWith(`/cfd_tunnel/${tunnelId}`));
  const connectionCleanups = (cloudflare: FakeCloudflare, tunnelId: string) => deleteURLs(cloudflare)
    .filter((url) => new URL(url).pathname.endsWith(`/cfd_tunnel/${tunnelId}/connections`));
  const retryNow = () => env.DB.prepare(
    "UPDATE installation_endpoints SET last_cleanup_attempt_at = 0 WHERE status = 'deleting'",
  ).run();

  it("names Cloudflare's still-connected refusal and cleans up connections", async () => {
    const tunnelId = "10000000-0000-4000-8000-000000000001";
    const refused = new CloudflareAPI(readConfig(env).cloudflare, async () => Response.json({
      errors: [{ code: 1_022, message: "Cannot delete a tunnel with active connections" }],
      result: null,
      success: false,
    }, { status: 400 }));
    await expect(refused.deleteTunnel(tunnelId)).rejects.toMatchObject({ code: "cf_tunnel_connected", status: 400 });

    const seen: string[] = [];
    const cleaned = new CloudflareAPI(readConfig(env).cloudflare, async (input, init) => {
      seen.push(`${init?.method} ${new URL(input.toString()).pathname}`);
      return jsonResult({});
    });
    await expect(cleaned.cleanupTunnelConnections(tunnelId)).resolves.toBeUndefined();
    expect(seen).toEqual([`DELETE /client/v4/accounts/${PRIMARY_ACCOUNT}/cfd_tunnel/${tunnelId}/connections`]);
    // A tunnel that is already gone has nothing to clean up.
    const gone = new CloudflareAPI(readConfig(env).cloudflare, async () => jsonNotFound());
    await expect(gone.cleanupTunnelConnections(tunnelId)).resolves.toBeUndefined();
  });

  it("drops the connections of a released tunnel and deletes it in the same attempt, and nothing hands it back", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "online-release@example.com");
    const old = await computerWithTunnel(worker, cloudflare, owner.token, "online-release", "0.1.140");
    const tunnel = tunnelOf(cloudflare, old);
    connected(tunnel);
    cloudflare.connectedTunnels.add(tunnel.id);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    cloudflare.calls.length = 0;

    await runScheduledCleanup(worker, minimum());

    expect(await endpointState(old.id)).toMatchObject({ status: "deleted", tunnel_id: null, dns_record_id: null, last_error_code: null });
    expect(cloudflare.tunnels.has(old.state.tunnel_name)).toBe(false);
    // Refused, connections dropped, deleted: back to back, as documented.
    expect(deleteURLs(cloudflare).filter((url) => !url.includes("/dns_records/")).map((url) => new URL(url).pathname.split("/").slice(-2).join("/")))
      .toEqual([`cfd_tunnel/${tunnel.id}`, `${tunnel.id}/connections`, `cfd_tunnel/${tunnel.id}`]);
    expect(tunnelDeletes(cloudflare, tunnel.id).every((url) => !url.includes("cascade"))).toBe(true);

    // The same old desktop asking again is refused before any provider call.
    const creates = () => cloudflare.calls.filter((entry) => entry.method === "POST" && entry.url.endsWith("/cfd_tunnel")).length;
    const before = creates();
    const again = await askForTunnel(worker, old, 1, minimum());
    expect(again.status).toBe(426);
    await expect(again.json()).resolves.toEqual({ error: "update_required" });
    expect(creates()).toBe(before);
  });

  it("deletes with cascade on the last round when cloudflared is back at once", async () => {
    const cloudflare = new FakeCloudflare();
    cloudflare.cascadeHonoured = true;
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "online-reconnect@example.com");
    const old = await computerWithTunnel(worker, cloudflare, owner.token, "online-reconnect", "0.1.140");
    const tunnel = tunnelOf(cloudflare, old);
    cloudflare.connectedTunnels.add(tunnel.id);
    cloudflare.reconnectsAfterCleanup = 2;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    cloudflare.calls.length = 0;

    await runScheduledCleanup(worker, minimum());

    expect(await endpointState(old.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(connectionCleanups(cloudflare, tunnel.id)).toHaveLength(2);
    const deletes = tunnelDeletes(cloudflare, tunnel.id);
    expect(deletes).toHaveLength(3);
    expect(deletes.map((url) => new URL(url).searchParams.get("cascade"))).toEqual([null, null, "true"]);
  });

  it("stays inside its call budget, backs off, and keeps the release marking while a tunnel stays connected", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "online-stuck@example.com");
    const first = await computerWithTunnel(worker, cloudflare, owner.token, "online-stuck-a", "0.1.140");
    const second = await computerWithTunnel(worker, cloudflare, owner.token, "online-stuck-b", "0.1.140");
    for (const each of [first, second]) cloudflare.connectedTunnels.add(tunnelOf(cloudflare, each).id);
    cloudflare.reconnectsAfterCleanup = 1_000;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const vars = minimum({ OMB_CLEANUP_SWEEP_LIMIT: "1" });
    const firstTunnel = tunnelOf(cloudflare, first).id;
    cloudflare.calls.length = 0;

    await runScheduledCleanup(worker, vars);

    expect(await endpointState(first.id)).toMatchObject({ status: "deleting", last_error_code: "cf_tunnel_connected", tunnel_id: firstTunnel });
    expect(await endpointState(second.id)).toMatchObject({ status: "ready" });
    // Bounded: the usual verified cleanup plus two rounds of cleanup and delete.
    expect(connectionCleanups(cloudflare, firstTunnel)).toHaveLength(2);
    expect(tunnelDeletes(cloudflare, firstTunnel)).toHaveLength(3);
    expect(cleanupCalls(cloudflare).length).toBeLessThanOrEqual(14);

    // Backing off, it neither takes the sweep's slot nor holds the release.
    cloudflare.calls.length = 0;
    await runScheduledCleanup(worker, vars);
    expect(tunnelDeletes(cloudflare, firstTunnel)).toHaveLength(0);
    expect(await endpointState(second.id)).toMatchObject({ status: "deleting", last_error_code: "cf_tunnel_connected" });

    // Once the connector stays down both go.
    cloudflare.reconnectsAfterCleanup = 0;
    await retryNow();
    await runScheduledCleanup(worker, vars);
    await retryNow();
    await runScheduledCleanup(worker, vars);
    for (const each of [first, second]) expect(await endpointState(each.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(cloudflare.tunnels.size).toBe(0);
  });

  it("records a failed connection cleanup, holds the release, and retries later", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "online-cleanup-fails@example.com");
    const first = await computerWithTunnel(worker, cloudflare, owner.token, "online-cleanup-fails-a", "0.1.140");
    const second = await computerWithTunnel(worker, cloudflare, owner.token, "online-cleanup-fails-b", "0.1.140");
    const tunnel = tunnelOf(cloudflare, first);
    cloudflare.connectedTunnels.add(tunnel.id);
    cloudflare.failures.add("cleanup_connections");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const vars = minimum({ OMB_CLEANUP_SWEEP_LIMIT: "1" });

    await runScheduledCleanup(worker, vars);
    expect(await endpointState(first.id)).toMatchObject({ status: "deleting", last_error_code: "cf_api_10000", tunnel_id: tunnel.id });
    expect(tunnelDeletes(cloudflare, tunnel.id)).toHaveLength(1);
    // A sweep that is failing for another reason still stops the marking.
    await runScheduledCleanup(worker, vars);
    expect(await endpointState(second.id)).toMatchObject({ status: "ready" });

    cloudflare.failures.delete("cleanup_connections");
    await retryNow();
    await runScheduledCleanup(worker, vars);
    expect(await endpointState(first.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(cloudflare.tunnels.has(first.state.tunnel_name)).toBe(false);
  });

  it("never forces an idle reclaim: a tunnel still connected is left, then the reclaim is cancelled", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "online-idle@example.com");
    const idle = await provisioned(worker, cloudflare, owner.token, "online-idle");
    await quiet(idle.id, 30 * DAY_MS);
    neverRan(idle.tunnel, 30);
    // Its connector came up after the last check: Cloudflare refuses the delete.
    cloudflare.connectedTunnels.add(idle.tunnel.id);
    cloudflare.cascadeHonoured = true;
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    cloudflare.calls.length = 0;

    await runScheduledCleanup(worker);

    const marked = await endpointState(idle.id);
    expect(marked).toMatchObject({ status: "deleting", last_error_code: "cf_tunnel_connected", tunnel_id: idle.tunnel.id });
    expect(marked.reclaim_requested_at).not.toBeNull();
    expect(connectionCleanups(cloudflare, idle.tunnel.id)).toHaveLength(0);
    expect(tunnelDeletes(cloudflare, idle.tunnel.id)).toHaveLength(1);
    expect(tunnelDeletes(cloudflare, idle.tunnel.id).some((url) => url.includes("cascade"))).toBe(false);

    connected(idle.tunnel);
    await retryNow();
    await runScheduledCleanup(worker);

    expect(await endpointState(idle.id)).toMatchObject({
      last_error_code: "reclaim_cancelled",
      reclaim_requested_at: null,
      status: "error",
      tunnel_id: idle.tunnel.id,
    });
    expect(cloudflare.tunnels.get(idle.state.tunnel_name)?.id).toBe(idle.tunnel.id);
    expect(connectionCleanups(cloudflare, idle.tunnel.id)).toHaveLength(0);
    expect(tunnelDeletes(cloudflare, idle.tunnel.id)).toHaveLength(1);
  });

  it("lets an owner delete an endpoint whose connector is still up", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "online-owner@example.com");
    const endpoint = await provisioned(worker, cloudflare, owner.token, "online-owner");
    connected(endpoint.tunnel);
    cloudflare.connectedTunnels.add(endpoint.tunnel.id);

    const deleted = await call(worker, "/v1/installations/self/endpoint", { method: "DELETE", token: endpoint.credential });

    expect(deleted.status).toBe(204);
    expect(await endpointState(endpoint.id)).toMatchObject({ status: "deleted", tunnel_id: null });
    expect(connectionCleanups(cloudflare, endpoint.tunnel.id)).toHaveLength(1);
  });
});

describe("self-hosted servers keep their tunnel", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    forgetTunnelRelease();
  });

  /** Tonight's switches: the old-phone cutoff on everyone, the reason from 0.1.152, the minimum at 0.1.145. */
  const live = (extra: Record<string, string> = {}) => relayVars({
    TUNNEL_LEGACY_PHONE_CUTOFF_PERCENT: "100",
    TUNNEL_REASON_MIN_VERSION: "0.1.152",
    TUNNEL_MIN_APP_VERSION: "0.1.145",
    RELAY_TUNNEL_RELEASE_PERCENT: "100",
    RELAY_TUNNEL_RELEASE_DAYS: "1",
    ...extra,
  });

  /** `openmausbot serve --tunnel` and `openmausbot login`: registration as any client sends it, `kind` only when given. */
  async function register(worker: TestWorker, accountToken: string, clientInstanceId: string, appVersion: string, kind?: string) {
    const response = await call(worker, "/v1/installations", {
      body: { clientInstanceId, name: "home-server", platform: "linux", appVersion, ...(kind ? { kind } : {}) },
      method: "POST",
      token: accountToken,
    });
    expect(response.status).toBe(201);
    const created = await response.json<{ credential: string; installation: { id: string } }>();
    return { appVersion, credential: created.credential, id: created.installation.id };
  }

  /** What every released server and fleet container sends: its version and nothing else, unless `kind` is given. */
  const provision = (worker: TestWorker, credential: string, body: Record<string, unknown> | undefined, vars = live()) =>
    call(worker, "/v1/installations/self/endpoint", {
      ...(body ? { body } : {}),
      env: { ...env, ...vars } as unknown as Env,
      method: "POST",
      token: credential,
    });

  const storedKind = async (id: string) => (await env.DB.prepare("SELECT kind FROM installations WHERE id = ?")
    .bind(id).first<{ kind: string | null }>())?.kind ?? null;

  it("gives a server that does not say what it is a tunnel under the cutoff, and the capacity answer at the limit", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "server-unlabelled@example.com");
    const server = await register(worker, owner.token, "server-unlabelled", "0.1.152");
    const fleet = await register(worker, owner.token, "fleet-unlabelled", "0.1.150");

    for (const each of [server, fleet]) {
      const response = await provision(worker, each.credential, { appVersion: each.appVersion });
      expect(response.status).toBe(200);
      const body = await response.json<{ connectorToken: string; endpoint: { url: string } }>();
      expect(body.connectorToken).toBe(CONNECTOR_TOKEN);
      // And again, now that it holds one.
      expect((await provision(worker, each.credential, { appVersion: each.appVersion })).status).toBe(200);
    }
    // No body at all, as a server with no version would send.
    const bare = await register(worker, owner.token, "server-bare", "0.1.152");
    expect((await provision(worker, bare.credential, undefined)).status).toBe(200);

    // At the limit: the 503 it retries on, never relay_capable "full".
    const late = await register(worker, owner.token, "server-late", "0.1.152");
    cloudflare.providerErrors.set("create_tunnel", 1_045);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const full = await provision(worker, late.credential, { appVersion: "0.1.152" });
    expect(full.status).toBe(503);
    await expect(full.json()).resolves.toEqual({ error: "endpoint_capacity" });

    // The minimum version still applies.
    const old = await register(worker, owner.token, "server-old", "0.1.140");
    const refused = await provision(worker, old.credential, { appVersion: "0.1.140" });
    expect(refused.status).toBe(426);
  });

  it("stores the kind a client reports, and a server is never answered relay_capable even once it uses the relay", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "server-labelled@example.com");
    const server = await register(worker, owner.token, "server-labelled", "0.1.153", "server");
    expect(await storedKind(server.id)).toBe("server");
    // Uses the relay (a relay token, phones reported) and sends what a desktop would: still a tunnel.
    expect(await reportPhones(worker, server, { e2e: 1, legacy: 0 }, live())).toBe(200);
    for (const body of [{ appVersion: "0.1.153", legacyDevices: 0 }, { appVersion: "0.1.153", legacyDevices: 2 }, { appVersion: "0.1.153" }]) {
      const response = await provision(worker, server.credential, body);
      expect(response.status).toBe(200);
    }

    // Reported later, on provisioning or with a relay token; the latest report wins.
    const later = await register(worker, owner.token, "server-later", "0.1.153");
    expect(await storedKind(later.id)).toBeNull();
    expect((await provision(worker, later.credential, { appVersion: "0.1.153", kind: "server" })).status).toBe(200);
    expect(await storedKind(later.id)).toBe("server");
    const relayToken = (kind: unknown) => call(worker, "/v1/installations/self/relay-token", {
      body: { appVersion: "0.1.153", devices: { e2e: 0, legacy: 0 }, kind },
      env: { ...env, ...live() } as unknown as Env,
      method: "POST",
      token: later.credential,
    });
    expect((await relayToken("desktop")).status).toBe(200);
    expect(await storedKind(later.id)).toBe("desktop");
    expect((await relayToken("server")).status).toBe(200);
    expect(await storedKind(later.id)).toBe("server");
    expect((await relayToken("robot")).status).toBe(400);
    expect((await provision(worker, later.credential, { appVersion: "0.1.153", kind: "robot" })).status).toBe(400);
    const badRegistration = await call(worker, "/v1/installations", {
      body: { clientInstanceId: "server-bad-kind", name: "x", platform: "linux", appVersion: "0.1.153", kind: "robot" },
      method: "POST",
      token: owner.token,
    });
    expect(badRegistration.status).toBe(400);
  });

  it("never marks a server's tunnel for the relay release or the cutoff, but the minimum version still removes it", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "server-cron@example.com");
    const server = await register(worker, owner.token, "server-cron", "0.1.153", "server");
    expect((await provision(worker, server.credential, { appVersion: "0.1.153" }, relayVars())).status).toBe(200);
    expect(await reportPhones(worker, server, { e2e: 1, legacy: 0 })).toBe(200);
    await clearSince(server.id, 5);
    const desktop = await computerWithTunnel(worker, cloudflare, owner.token, "server-cron-desktop");
    expect(await reportPhones(worker, desktop, { e2e: 1, legacy: 0 })).toBe(200);
    await clearSince(desktop.id, 5);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    expect(await releaseHealth(worker, live())).toMatchObject({
      relayProven: { eligible: 1 },
      legacyPhoneCutoff: { eligible: 0 },
    });
    await runScheduledCleanup(worker, live());
    expect((await endpointState(desktop.id)).status).toBe("deleted");
    expect((await endpointState(server.id)).status).toBe("ready");
    expect((await provision(worker, server.credential, { appVersion: "0.1.153" })).status).toBe(200);

    // Below the minimum a server is treated as any installation.
    const old = await register(worker, owner.token, "server-cron-old", "0.1.140", "server");
    expect((await provision(worker, old.credential, { appVersion: "0.1.140" }, relayVars())).status).toBe(200);
    await runScheduledCleanup(worker, live());
    expect((await endpointState(old.id)).status).toBe("deleted");
    expect((await endpointState(server.id)).status).toBe("ready");
  });

  it("answers every desktop exactly as before", async () => {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, "server-desktops@example.com");
    const answer = async (response: Response) => ({ status: response.status, body: response.status === 200 ? "endpoint" : await response.json() });
    const relayDesktop = async (name: string) => {
      const installation = await createInstallation(worker, owner.token, name, "0.1.152");
      const computer = { appVersion: "0.1.152", credential: installation.credential, id: installation.installation.id };
      expect(await reportPhones(worker, computer, { e2e: 1, legacy: 0 }, live())).toBe(200);
      return computer;
    };
    const retired = { status: 409, body: { error: "relay_capable", tunnel: "retired" } };

    // On the relay, no tunnel: no old phone, old phones, the companion not running (no count), or saying it is a desktop.
    const none = await relayDesktop("desktop-none");
    expect(await answer(await provision(worker, none.credential, { appVersion: "0.1.152", legacyDevices: 0 })))
      .toEqual({ status: 409, body: { error: "relay_capable" } });
    const phones = await relayDesktop("desktop-phones");
    expect(await answer(await provision(worker, phones.credential, { appVersion: "0.1.152", legacyDevices: 2 }))).toEqual(retired);
    const companionOff = await relayDesktop("desktop-companion-off");
    expect(await answer(await provision(worker, companionOff.credential, { appVersion: "0.1.152" }))).toEqual(retired);
    const saysDesktop = await createInstallation(worker, owner.token, "desktop-says-so", "0.1.152");
    expect(await answer(await provision(worker, saysDesktop.credential, { appVersion: "0.1.152", kind: "desktop" }))).toEqual(retired);

    // Holding a tunnel: kept while the relay has not carried it lately, given up once it has.
    const holding = await computerWithTunnel(worker, cloudflare, owner.token, "desktop-holding", "0.1.152");
    expect(await answer(await provision(worker, holding.credential, { appVersion: "0.1.152", legacyDevices: 2 }))).toEqual({ status: 200, body: "endpoint" });
    expect(await reportPhones(worker, holding, { e2e: 0, legacy: 2 }, live())).toBe(200);
    expect(await answer(await provision(worker, holding.credential, { appVersion: "0.1.152", legacyDevices: 2 }))).toEqual(retired);

    // Cutoff off: an old phone gets a tunnel, none does not; at the limit a release that reads the reason pairs over
    // the relay and an older one keeps the 503.
    const off = live({ TUNNEL_LEGACY_PHONE_CUTOFF_PERCENT: "0" });
    const fresh = await relayDesktop("desktop-cutoff-off");
    expect(await answer(await provision(worker, fresh.credential, { appVersion: "0.1.152", legacyDevices: 0 }, off)))
      .toEqual({ status: 409, body: { error: "relay_capable" } });
    expect(await answer(await provision(worker, fresh.credential, { appVersion: "0.1.152", legacyDevices: 1 }, off))).toEqual({ status: 200, body: "endpoint" });
    cloudflare.providerErrors.set("create_tunnel", 1_045);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const atLimit = await relayDesktop("desktop-at-limit");
    expect(await answer(await provision(worker, atLimit.credential, { appVersion: "0.1.152", legacyDevices: 1 }, off)))
      .toEqual({ status: 409, body: { error: "relay_capable", tunnel: "full" } });
    const older = await createInstallation(worker, owner.token, "desktop-older", "0.1.151");
    expect(await answer(await provision(worker, older.credential, { appVersion: "0.1.151", legacyDevices: 1 }, off)))
      .toEqual({ status: 503, body: { error: "endpoint_capacity" } });
    // Below the minimum.
    const old = await createInstallation(worker, owner.token, "desktop-old", "0.1.140");
    expect(await answer(await provision(worker, old.credential, { appVersion: "0.1.140", legacyDevices: 0 })))
      .toEqual({ status: 426, body: { error: "update_required" } });
  });
});

const RELEASE_WRITE = Symbol("release-write");

/** An installations update that sets app_version fails before it runs. */
function releaseWriteFails(db: D1Database): D1Database {
  const failing = (sql: string) => /UPDATE\s+installations\b[\s\S]*\bapp_version\s*=/i.test(sql);
  const wrap = (statement: D1PreparedStatement, sql: string): D1PreparedStatement => new Proxy(statement, {
    get(target, property) {
      if (property === RELEASE_WRITE) return { fail: failing(sql), statement: target };
      if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values), sql);
      if (property === "run" && failing(sql)) return () => Promise.reject(new Error("release write failed"));
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (property === "batch") {
        return (statements: D1PreparedStatement[]) => {
          const marked = statements.map((each) => (each as unknown as Record<symbol, { fail: boolean; statement: D1PreparedStatement }>)[RELEASE_WRITE]);
          if (marked.some((each) => each?.fail)) return Promise.reject(new Error("release write failed"));
          return target.batch(marked.map((each) => each.statement));
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("an endpoint request that does not store the running release", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    forgetTunnelRelease();
  });

  const minimum = () => relayEnv({ TUNNEL_MIN_APP_VERSION: "0.1.145" });

  async function quietOldComputer() {
    const cloudflare = new FakeCloudflare();
    const worker = createWorker(cloudflare.fetch);
    const owner = await signIn(worker, `endpoint-sighting-${crypto.randomUUID()}@example.com`);
    const computer = await computerWithTunnel(worker, cloudflare, owner.token, "endpoint-sighting", "0.1.140");
    const seenAt = Date.now() - 3 * DAY_MS;
    await env.DB.prepare("UPDATE installations SET app_version = ?, last_seen_at = ? WHERE id = ?")
      .bind("0.1.140", seenAt, computer.id).run();
    return { worker, computer, seenAt };
  }

  async function storedRelease(id: string) {
    return env.DB.prepare("SELECT app_version, last_seen_at FROM installations WHERE id = ?").bind(id).first();
  }

  async function cutoffLeavesReady(id: string) {
    const live = minimum();
    forgetTunnelRelease();
    await releaseTunnels(live, readConfig(live), "endpoint-sighting");
    expect(await env.DB.prepare("SELECT status FROM installation_endpoints WHERE installation_id = ?").bind(id).first())
      .toEqual({ status: "ready" });
  }

  it("checks in for a rejected body without storing a release", async () => {
    const { worker, computer, seenAt } = await quietOldComputer();
    const response = await call(worker, "/v1/installations/self/endpoint", {
      body: { appVersion: 103 },
      env: minimum(),
      method: "POST",
      token: computer.credential,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_request" });
    const stored = await storedRelease(computer.id) as { app_version: string; last_seen_at: number } | null;
    expect(stored?.app_version).toBe("0.1.140");
    expect(stored?.last_seen_at).toBeGreaterThan(seenAt);
  });

  it("does not count the computer as recently seen when the release write fails", async () => {
    const { worker, computer, seenAt } = await quietOldComputer();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const live = minimum();
    const response = await call(worker, "/v1/installations/self/endpoint", {
      body: { appVersion: "0.1.151", legacyDevices: 1 },
      env: { ...live, DB: releaseWriteFails(env.DB) } as unknown as Env,
      method: "POST",
      token: computer.credential,
    });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "internal_error" });
    expect(await storedRelease(computer.id)).toEqual({ app_version: "0.1.140", last_seen_at: seenAt });
    await cutoffLeavesReady(computer.id);
  });
});
