// Sign in with Composio against a fake of the two CLI login routes Composio's own `composio login` calls: approved,
// refused, timed out and cancelled. The key comes back once, only to an admin, and never to a request without the secret.
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createComposioSignIn, SIGN_IN_TIMEOUT_MS } from "./composio-sign-in.ts";
import { requiredScope } from "./request-auth.ts";
import { createComposioUserRoutes } from "./routes/composio-users.ts";

const KEY = "uak_fixture_signed_in";
let api: Server;
const sessions = new Map<string, { challenge: string; status: "pending" | "linked"; scope: string }>();
const polls: Array<{ id: string; secretOk: boolean }> = [];
let made = 0;

beforeAll(async () => {
  api = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "POST" && url.pathname === "/api/v3.1/cli/create-session") {
      const body = JSON.parse(raw) as { scope: string; code_challenge: string; code_challenge_method: string };
      if (req.headers["x-api-key"] || req.headers["x-user-api-key"] || body.code_challenge_method !== "S256") return json(400, { error: { message: "bad request" } });
      const id = `00000000-0000-4000-8000-00000000000${++made}`;
      sessions.set(id, { challenge: body.code_challenge, status: "pending", scope: body.scope });
      return json(201, { id, code: "ABC123", expiresAt: new Date(Date.now() + SIGN_IN_TIMEOUT_MS).toISOString(), status: "pending", scope: body.scope, code_challenge_method: "S256" });
    }
    if (req.method === "GET" && url.pathname === "/api/v3.1/cli/get-session") {
      const session = sessions.get(url.searchParams.get("id") ?? "");
      if (!session) return json(404, { error: { message: "Session not found or expired" } });
      const secret = String(req.headers["x-cli-session-secret"] ?? "");
      const secretOk = createHash("sha256").update(secret).digest("base64url") === session.challenge;
      polls.push({ id: url.searchParams.get("id")!, secretOk });
      if (!secretOk) return json(401, { error: { message: "wrong session secret" } });
      return json(200, { id: url.searchParams.get("id"), code: "ABC123", status: session.status, expiresAt: "", account: session.status === "linked" ? { id: "acc", email: "owner@example.test", name: "Owner" } : null, api_key: session.status === "linked" ? KEY : null, scope: session.scope });
    }
    return json(404, { error: { message: "not found" } });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  process.env.OMB_COMPOSIO_API = `http://127.0.0.1:${(api.address() as { port: number }).port}/api/v3.1`;
});

afterAll(async () => {
  delete process.env.OMB_COMPOSIO_API;
  await new Promise<void>((resolve) => api.close(() => resolve()));
});

beforeEach(() => { sessions.clear(); polls.length = 0; });

function clock() {
  let at = 1_000_000;
  return { now: () => at, pass: (ms: number) => { at += ms; } };
}

const onlySession = () => [...sessions][0]!;

describe("Sign in with Composio", () => {
  it("opens Composio's own approval page for a user-scoped session, waits, and hands the personal key over once when approved", async () => {
    const time = clock();
    const signIn = createComposioSignIn({ now: time.now });
    const started = await signIn.start();
    const [id, session] = onlySession();
    expect(started).toEqual({ state: "waiting", url: `https://dashboard.composio.dev/?cliKey=${id}` });
    expect(session.scope).toBe("user");
    expect(await signIn.poll()).toMatchObject({ state: "waiting" });
    session.status = "linked";
    time.pass(5_000);
    expect(await signIn.poll()).toEqual({ state: "linked", key: KEY });
    expect(await signIn.poll()).toEqual({ state: "none" });
    expect(polls.every((poll) => poll.secretOk)).toBe(true);
  });

  it("polls no faster than Composio's CLI does", async () => {
    const time = clock();
    const signIn = createComposioSignIn({ now: time.now });
    await signIn.start();
    for (let n = 0; n < 4; n += 1) await signIn.poll();
    expect(polls).toHaveLength(1);
    time.pass(5_000);
    await signIn.poll();
    expect(polls).toHaveLength(2);
  });

  it("says Composio refused when the session is gone or declined", async () => {
    const time = clock();
    const signIn = createComposioSignIn({ now: time.now });
    await signIn.start();
    sessions.clear();
    expect(await signIn.poll()).toEqual({ state: "refused", reason: "Session not found or expired" });
    expect(await signIn.poll()).toEqual({ state: "none" });
  });

  it("stops after ten minutes, as the CLI does, without asking Composio again", async () => {
    const time = clock();
    const signIn = createComposioSignIn({ now: time.now });
    await signIn.start();
    time.pass(SIGN_IN_TIMEOUT_MS);
    expect(await signIn.poll()).toEqual({ state: "timedOut" });
    expect(polls).toEqual([]);
  });

  it("forgets the session when cancelled, so an approval afterwards gives nothing", async () => {
    const time = clock();
    const signIn = createComposioSignIn({ now: time.now });
    await signIn.start();
    signIn.cancel();
    onlySession()[1].status = "linked";
    time.pass(5_000);
    expect(await signIn.poll()).toEqual({ state: "none" });
    expect(polls).toEqual([]);
  });

  it("cancels unread superseded/5xx streams, rejects oversized JSON payloads, and decodes UTF-8 BOM JSON", async () => {
    const time = clock();
    let cancelledSuperseded = false;
    let cancelled503 = false;
    let cancelledHeader = false;
    let cancelledChunked = false;
    let pulled = 0;

    let step = 0;
    const signIn = createComposioSignIn({
      now: time.now,
      fetchImpl: (async () => {
        step += 1;
        if (step === 1) {
          const bomStart = new Uint8Array([
            0xef, 0xbb, 0xbf,
            ...new TextEncoder().encode(JSON.stringify({ id: "00000000-0000-4000-8000-000000000099" })),
          ]);
          return new Response(bomStart, { status: 201 });
        }
        if (step === 2) {
          return new Response(new ReadableStream<Uint8Array>({
            cancel() { cancelled503 = true; },
          }), { status: 503 });
        }
        if (step === 3) {
          return new Response(new ReadableStream<Uint8Array>({
            cancel() { cancelledHeader = true; },
          }), { status: 200, headers: { "content-length": String(70 * 1024) } });
        }
        if (step === 4) {
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              pulled += 1;
              controller.enqueue(new Uint8Array(32 * 1024).fill(0x61));
              if (pulled >= 10) controller.close();
            },
            cancel() { cancelledChunked = true; },
          }), { status: 200 });
        }
        if (step === 5) {
          const bomPoll = new Uint8Array([
            0xef, 0xbb, 0xbf,
            ...new TextEncoder().encode(JSON.stringify({ status: "pending" })),
          ]);
          return new Response(bomPoll, { status: 200 });
        }
        if (step === 6) {
          signIn.cancel();
          return new Response(new ReadableStream<Uint8Array>({
            cancel() { cancelledSuperseded = true; },
          }), { status: 200 });
        }
        if (step === 7) {
          return Response.json({ id: "00000000-0000-4000-8000-000000000100" }, { status: 201 });
        }
        const bomLinked = new Uint8Array([
          0xef, 0xbb, 0xbf,
          ...new TextEncoder().encode(JSON.stringify({ status: "linked", api_key: KEY })),
        ]);
        return new Response(bomLinked, { status: 200 });
      }) as typeof fetch,
    });

    await expect(signIn.start()).resolves.toMatchObject({ state: "waiting" });

    time.pass(5_000);
    await expect(signIn.poll()).resolves.toMatchObject({ state: "waiting" });
    expect(cancelled503).toBe(true);

    time.pass(5_000);
    await expect(signIn.poll()).rejects.toThrow();
    expect(cancelledHeader).toBe(true);

    time.pass(5_000);
    await expect(signIn.poll()).rejects.toThrow();
    expect(cancelledChunked).toBe(true);
    expect(pulled).toBeLessThan(10);

    time.pass(5_000);
    await expect(signIn.poll()).resolves.toMatchObject({ state: "waiting" });

    time.pass(5_000);
    await expect(signIn.poll()).resolves.toEqual({ state: "none" });
    expect(cancelledSuperseded).toBe(true);

    await signIn.start();
    time.pass(5_000);
    await expect(signIn.poll()).resolves.toEqual({ state: "linked", key: KEY });
  });

  it("ignores a linked poll response if cancelled or superseded while reading its body", async () => {
    const time = clock();
    let releaseBodyA!: (chunk: Uint8Array) => void;
    let bodyPullStartedA!: () => void;
    const pullPromiseA = new Promise<void>((resolve) => { bodyPullStartedA = resolve; });

    let releaseBodyB!: (chunk: Uint8Array) => void;
    let bodyPullStartedB!: () => void;
    const pullPromiseB = new Promise<void>((resolve) => { bodyPullStartedB = resolve; });

    let step = 0;
    const signIn = createComposioSignIn({
      now: time.now,
      fetchImpl: (async () => {
        step += 1;
        if (step === 1) return Response.json({ id: "00000000-0000-4000-8000-000000000201" }, { status: 201 });
        if (step === 2) {
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              bodyPullStartedA();
              const chunk = await new Promise<Uint8Array>((resolve) => { releaseBodyA = resolve; });
              controller.enqueue(chunk);
              controller.close();
            },
          }), { status: 200 });
        }
        if (step === 3) return Response.json({ id: "00000000-0000-4000-8000-000000000202" }, { status: 201 });
        if (step === 4) {
          return new Response(new ReadableStream<Uint8Array>({
            async start(controller) {
              bodyPullStartedB();
              const chunk = await new Promise<Uint8Array>((resolve) => { releaseBodyB = resolve; });
              controller.enqueue(chunk);
              controller.close();
            },
          }), { status: 200 });
        }
        if (step === 5) return Response.json({ id: "00000000-0000-4000-8000-000000000203" }, { status: 201 });
        return Response.json({ status: "pending" }, { status: 200 });
      }) as typeof fetch,
    });

    // Case A: cancel() during body read returns "none" and never leaks the linked key.
    await signIn.start();
    time.pass(5_000);
    const pollA = signIn.poll();
    await pullPromiseA;
    signIn.cancel();
    releaseBodyA(new TextEncoder().encode(JSON.stringify({ status: "linked", api_key: KEY })));
    await expect(pollA).resolves.toEqual({ state: "none" });
    expect(await signIn.poll()).toEqual({ state: "none" });

    // Case B: start() during body read keeps the replacement session alive instead of clearing pending.
    await signIn.start();
    time.pass(5_000);
    const pollB = signIn.poll();
    await pullPromiseB;
    const replacement = await signIn.start();
    if (replacement.state !== "waiting") throw new Error(`expected waiting, got ${replacement.state}`);
    releaseBodyB(new TextEncoder().encode(JSON.stringify({ status: "linked", api_key: KEY })));
    await expect(pollB).resolves.toEqual({ state: "waiting", url: replacement.url });
    time.pass(5_000);
    await expect(signIn.poll()).resolves.toEqual({ state: "waiting", url: replacement.url });
  });
});

describe("the sign-in routes", () => {
  function routes(shared: boolean, held = false) {
    const handler = createComposioUserRoutes({
      cfg: () => ({}), shared: () => shared, personalHeld: () => held, mode: () => "unavailable",
      state: async () => { throw new Error("unused"); }, switchUser: async () => { throw new Error("unused"); }, rediscover: async () => { throw new Error("unused"); },
      signIn: createComposioSignIn(), switched: () => undefined,
    });
    return async (method: "GET" | "POST" | "DELETE") => {
      const replies: Array<{ status: number; body: unknown }> = [];
      await handler({ req: {}, res: {}, url: new URL("http://host/api/connectors/composio-sign-in"), path: "/api/connectors/composio-sign-in", method, auth: {},
        json: (_res: unknown, status: number, body: unknown) => { replies.push({ status, body }); }, readBody: async () => null } as unknown as Parameters<typeof handler>[0]);
      return replies[0]!;
    };
  }

  it("are an admin's only, as saving a key is", () => {
    for (const method of ["GET", "POST", "DELETE"]) expect(requiredScope(method, "/api/connectors/composio-sign-in")).toBe("admin");
  });

  it("are not offered where a personal key isn't: a server several people share, or one with a guest", async () => {
    for (const call of [routes(true), routes(false, true)]) {
      for (const method of ["POST", "GET", "DELETE"] as const) expect((await call(method)).status).toBe(403);
    }
    expect(sessions.size).toBe(0);
  });

  it("start, report and cancel on a computer that is one person's", async () => {
    const call = routes(false);
    expect(await call("POST")).toMatchObject({ status: 200, body: { state: "waiting", url: expect.stringContaining("?cliKey=") } });
    expect(await call("GET")).toMatchObject({ status: 200, body: { state: "waiting" } });
    expect(await call("DELETE")).toEqual({ status: 200, body: { state: "none" } });
    expect(await call("GET")).toEqual({ status: 200, body: { state: "none" } });
  });
});
