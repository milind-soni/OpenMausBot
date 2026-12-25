import { channel } from "node:diagnostics_channel";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { describe, expect, it, vi } from "vitest";

import { neverSent, postForm, revokeTokens, tokensFrom } from "./mcp-oauth-form.ts";

const MAX_BODY = 256 * 1024;

describe("postForm", () => {
  it("encodes client auth according to client method", async () => {
    const seen: Array<{ headers: Record<string, string>; params: URLSearchParams }> = [];
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = init?.headers as Record<string, string>;
      const params = new URLSearchParams(String(init?.body ?? ""));
      seen.push({ headers, params });
      return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
    });

    await postForm("https://auth.example/token", { grant_type: "client_credentials" }, {
      id: "id+1", secret: "sec/=+2", method: "client_secret_basic",
    }, fetchMock);
    expect(seen[0]!.headers.authorization).toBe(`Basic ${Buffer.from("id%2B1:sec%2F%3D%2B2").toString("base64")}`);
    expect(seen[0]!.params.has("client_id")).toBe(false);

    await postForm("https://auth.example/token", { grant_type: "client_credentials" }, {
      id: "id+1", secret: "sec/=+2", method: "client_secret_post",
    }, fetchMock);
    expect(seen[1]!.headers.authorization).toBeUndefined();
    expect(seen[1]!.params.get("client_id")).toBe("id+1");
    expect(seen[1]!.params.get("client_secret")).toBe("sec/=+2");

    await postForm("https://auth.example/token", { grant_type: "client_credentials" }, {
      id: "pub", method: "none",
    }, fetchMock);
    expect(seen[2]!.params.get("client_id")).toBe("pub");
    expect(seen[2]!.params.has("client_secret")).toBe(false);
  });

  it("parses chunked UTF-8 JSON object responses up to 256 KiB including split multi-byte characters", async () => {
    const prefix = '{"access_token":"tok","note":"é';
    const suffix = '"}';
    const padLen = MAX_BODY - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(suffix, "utf8");
    const full = Buffer.concat([Buffer.from(prefix, "utf8"), Buffer.alloc(padLen, 0x61), Buffer.from(suffix, "utf8")]);
    expect(full.byteLength).toBe(MAX_BODY);
    const eIndex = prefix.indexOf("é");
    const splitAt = Buffer.byteLength(prefix.slice(0, eIndex), "utf8") + 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(full.subarray(0, splitAt));
        controller.enqueue(full.subarray(splitAt));
        controller.close();
      },
    });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(stream, {
      status: 200,
      headers: { "retry-after": "30" },
    }));

    const result = await postForm("https://auth.example/token", { grant_type: "refresh_token" }, undefined, fetchMock);
    expect(result.status).toBe(200);
    expect(result.retryAfter).toBe("30");
    expect(result.body.access_token).toBe("tok");
    expect(String(result.body.note).startsWith("é")).toBe(true);
  });

  it("returns empty body object for non-object JSON, and marks a body it could not read", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify(["not", "an", "object"]), { status: 400 }))
      .mockResolvedValueOnce(new Response("{not-json", { status: 502, headers: { "retry-after": "5" } }));

    expect(await postForm("https://auth.example/token", { a: "1" }, undefined, fetchMock)).toEqual({
      status: 400, body: {}, retryAfter: null,
    });
    expect(await postForm("https://auth.example/token", { a: "1" }, undefined, fetchMock)).toEqual({
      status: 502, body: {}, retryAfter: "5", unreadable: true,
    });
  });

  it("rejects oversized Content-Length before pulling any stream chunks", async () => {
    const pull = vi.fn();
    const cancel = vi.fn(async () => {});
    const stream = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(stream, {
      status: 429,
      headers: { "content-length": String(MAX_BODY + 1), "retry-after": "12" },
    }));

    const result = await postForm("https://auth.example/token", { a: "1" }, undefined, fetchMock);
    expect(result).toEqual({ status: 429, body: {}, retryAfter: "12", tooLarge: true });
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("stops streaming and cancels as soon as chunked bytes exceed 256 KiB", async () => {
    let pulled = 0;
    const cancel = vi.fn(async () => {});
    const chunk = new Uint8Array(128 * 1024).fill(0x61);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(pulled <= 2 ? chunk : new Uint8Array(16).fill(0x62));
      },
      cancel,
    }, { highWaterMark: 0 });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(stream, {
      status: 200,
      headers: { "retry-after": "60" },
    }));

    const result = await postForm("https://auth.example/token", { a: "1" }, undefined, fetchMock);
    expect(result).toEqual({ status: 200, body: {}, retryAfter: "60", tooLarge: true });
    expect(pulled).toBe(3);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("strips a leading UTF-8 BOM from JSON responses", async () => {
    const payload = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('{"access_token":"bom-tok"}', "utf8"),
    ]);
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(payload, { status: 200 }));
    expect(await postForm("https://auth.example/token", { a: "1" }, undefined, fetchMock)).toEqual({
      status: 200,
      body: { access_token: "bom-tok" },
      retryAfter: null,
    });
  });
});

describe("revokeTokens", () => {
  const endpoint = "https://auth.example/revoke";
  const client = { id: "client", method: "none" as const };
  const reply = (status: number, body: Record<string, unknown> = {}) => ({ status, body, retryAfter: null });

  it("chooses the refresh token before the access token and accepts a 2xx answer", async () => {
    const post = vi.fn<typeof postForm>(async () => reply(200));
    await expect(revokeTokens(endpoint, { access: "access", refresh: "refresh" }, client, post)).resolves.toBe(true);
    expect(post).toHaveBeenCalledWith(endpoint, { token: "refresh" }, client);
  });

  it("returns true without a POST when the endpoint or token is absent", async () => {
    const post = vi.fn<typeof postForm>();
    await expect(revokeTokens(undefined, { access: "access" }, client, post)).resolves.toBe(true);
    await expect(revokeTokens(endpoint, undefined, client, post)).resolves.toBe(true);
    expect(post).not.toHaveBeenCalled();
  });

  it("returns false when the POST throws", async () => {
    const post = vi.fn<typeof postForm>(() => { throw new Error("down"); });
    await expect(revokeTokens(endpoint, { access: "access" }, client, post)).resolves.toBe(false);
  });

  it("returns false on an HTTP failure", async () => {
    const post = vi.fn<typeof postForm>(async () => reply(503, { error: "backend_error" }));
    await expect(revokeTokens(endpoint, { access: "access" }, client, post)).resolves.toBe(false);
  });

  it("accepts invalid_token as already revoked", async () => {
    const post = vi.fn<typeof postForm>(async () => reply(400, { error: "invalid_token" }));
    await expect(revokeTokens(endpoint, { access: "access" }, client, post)).resolves.toBe(true);
  });
});

describe("tokensFrom and neverSent", () => {
  it("extracts tokens and preserves refresh_token and scope when carryScope is enabled", () => {
    const prev = { access: "old", refresh: "r1", scope: "read write" };
    expect(tokensFrom({ access_token: "new", expires_in: 60 }, prev, true)).toMatchObject({
      access: "new",
      refresh: "r1",
      scope: "read write",
      expiresAt: expect.any(Number),
    });
    expect(tokensFrom({ access_token: "new" }, prev, false)).toEqual({
      access: "new",
      refresh: "r1",
    });
    expect(tokensFrom({ error: "invalid_grant" })).toBeNull();
  });

  it("detects pre-connect network failures in neverSent", () => {
    expect(neverSent({ cause: { code: "ECONNREFUSED" } })).toBe(true);
    expect(neverSent({ cause: { code: "ERR_OTHER" } })).toBe(false);
    expect(neverSent(null)).toBe(false);
  });
});

describe("a token request that never left", () => {
  const timedOut = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
  const failure = (fetchImpl: typeof fetch) => postForm("https://auth.example/token", { grant_type: "refresh_token" }, undefined, fetchImpl)
    .then(() => { throw new Error("expected the request to fail"); }, (error: unknown) => error);

  it("counts a request whose headers were never written as never sent", async () => {
    const error = await failure(async () => {
      channel("undici:request:create").publish({ request: {} });
      throw timedOut();
    });
    expect(neverSent(error)).toBe(true);
  });

  it("keeps a request whose headers were written as maybe sent", async () => {
    const error = await failure(async () => {
      const request = {};
      channel("undici:request:create").publish({ request });
      channel("undici:client:sendHeaders").publish({ request });
      throw timedOut();
    });
    expect(neverSent(error)).toBe(false);
  });

  it("keeps a failure it saw no request for as maybe sent", async () => {
    expect(neverSent(await failure(async () => { throw timedOut(); }))).toBe(false);
  });

  it("sees the headers Node's own fetch writes", async () => {
    const server = createServer((request) => request.socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const created = new Set<unknown>();
    const written = new Set<unknown>();
    const onCreate = (message: unknown) => { created.add((message as { request: unknown }).request); };
    const onWrite = (message: unknown) => { written.add((message as { request: unknown }).request); };
    channel("undici:request:create").subscribe(onCreate);
    channel("undici:client:sendHeaders").subscribe(onWrite);
    try {
      const { port } = server.address() as AddressInfo;
      const error = await postForm(`http://127.0.0.1:${port}/token`, { grant_type: "refresh_token" }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect([...created].some((request) => written.has(request))).toBe(true);
      expect(neverSent(error)).toBe(false);
    } finally {
      channel("undici:request:create").unsubscribe(onCreate);
      channel("undici:client:sendHeaders").unsubscribe(onWrite);
      server.close();
    }
  });
});
