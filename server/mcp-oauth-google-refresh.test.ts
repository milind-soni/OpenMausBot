// The person's own Google app (not MausBot's relay): Google keeps the refresh token it issued, so a refresh whose answer
// was lost, or a reply this app cannot read, must not end the sign-in. The relay replaces the token on every use and is
// covered by mcp-oauth-refresh-races.test.ts and google-sign-in-relay.test.ts.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { McpOAuthManager } from "./mcp-oauth.ts";
import { GOOGLE_ACCOUNT_KEY } from "./mcp-oauth-google.ts";
import type { McpOAuthRecord } from "./mcp-oauth-store.ts";

interface PendingRequest {
  form: URLSearchParams;
  response: ServerResponse;
}

const resource = "https://gmail.googleapis.com/mcp";
let directory: string;
let server: Server;
let manager: McpOAuthManager;
let requests: PendingRequest[];
let waiters: Array<(request: PendingRequest) => void>;

function nextRequest(): Promise<PendingRequest> {
  const ready = requests.shift();
  return ready ? Promise.resolve(ready) : new Promise((resolve) => waiters.push(resolve));
}

function reply(request: PendingRequest, status: number, body: unknown): void {
  request.response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  directory = mkdtempSync(join(tmpdir(), "mcp-google-refresh-"));
  requests = [];
  waiters = [];
  server = createServer((request, response) => {
    void (async () => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      const pending = { form: new URLSearchParams(body), response };
      const waiter = waiters.shift();
      if (waiter) waiter(pending);
      else requests.push(pending);
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fixture address");
  manager = new McpOAuthManager({ file: join(directory, "oauth.json") });
  const record: McpOAuthRecord = {
    url: resource, state: "signed-in", clientId: "own-app.apps.googleusercontent.com",
    tokenEndpoint: `http://127.0.0.1:${address.port}/token`,
    tokens: { access: "old-access", refresh: "old-refresh", expiresAt: Date.now() - 1 },
  };
  manager.adopt(GOOGLE_ACCOUNT_KEY, resource, record);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  manager.dispose();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(directory, { recursive: true, force: true });
});

it("keeps the sign-in when the answer to a refresh was lost, and asks again once it cannot come", async () => {
  const first = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const request = await nextRequest();
  expect(request.form.get("refresh_token")).toBe("old-refresh");
  request.response.destroy();
  expect(await first).toBeNull();
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource), "a dropped answer does not end the sign-in").toBe("signed-in");

  // The attempt that sent the token may still answer: it is not presented again yet.
  expect(await manager.accessToken(GOOGLE_ACCOUNT_KEY, resource)).toBeNull();
  expect(requests).toHaveLength(0);

  // Past that attempt's window, the same token is presented again, and Google keeps it.
  vi.setSystemTime(Date.now() + 2 * 60_000);
  const second = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const again = await nextRequest();
  expect(again.form.get("refresh_token")).toBe("old-refresh");
  reply(again, 200, { access_token: "fresh-access", expires_in: 3600 });
  expect(await second).toBe("fresh-access");
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource)).toBe("signed-in");
});

it("keeps the renewed token when a Test writes its diagnosis while the answer is on its way", async () => {
  const first = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const request = await nextRequest();
  manager.noteRefused(GOOGLE_ACCOUNT_KEY, resource, true);
  reply(request, 200, { access_token: "fresh-access", expires_in: 3600 });
  expect(await first, "the answer belongs to the sign-in the request started on").toBe("fresh-access");
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource)).toBe("signed-in");
  expect(manager.signInRecord(GOOGLE_ACCOUNT_KEY, resource)?.refused, "the diagnosis still stands").toBe("agent-app");
});

it("keeps the sign-in when a refresh times out after the request left", async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const first = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const request = await nextRequest();
  expect(request.form.get("refresh_token")).toBe("old-refresh");
  // The server never answers: the request's own timeout ends it.
  expect(timeout.mock.calls).toEqual([[10_000]]);
  deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  expect(await first).toBeNull();
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource)).toBe("signed-in");
}, 30_000);

it("asks again with the same token when a 200 answer is too large to read", async () => {
  const first = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const request = await nextRequest();
  reply(request, 200, { access_token: "new-access", pad: "x".repeat(256 * 1024 + 128) });
  expect(await first).toBeNull();
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource)).toBe("signed-in");

  const second = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const again = await nextRequest();
  expect(again.form.get("refresh_token")).toBe("old-refresh");
  reply(again, 200, { access_token: "retried-access", expires_in: 3600 });
  expect(await second).toBe("retried-access");
});

it("waits before presenting the token again when a 200 answer is lost while being read", async () => {
  const first = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const request = await nextRequest();
  expect(request.form.get("refresh_token")).toBe("old-refresh");
  // The headers arrive and the body is cut off: a reply lost on its way here, not a server that issued nothing.
  request.response.writeHead(200, { "content-type": "application/json" });
  request.response.end("{\"access_token\":\"cut");
  expect(await first).toBeNull();
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource), "a lost body does not end the sign-in").toBe("signed-in");

  // The attempt that sent the token may still answer: it is not presented again yet.
  expect(await manager.accessToken(GOOGLE_ACCOUNT_KEY, resource)).toBeNull();
  expect(requests).toHaveLength(0);

  vi.setSystemTime(Date.now() + 2 * 60_000);
  const second = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const again = await nextRequest();
  expect(again.form.get("refresh_token")).toBe("old-refresh");
  reply(again, 200, { access_token: "fresh-access", expires_in: 3600 });
  expect(await second).toBe("fresh-access");
});

it("ends the sign-in when Google refuses the refresh token itself", async () => {
  const first = manager.accessToken(GOOGLE_ACCOUNT_KEY, resource);
  const request = await nextRequest();
  reply(request, 400, { error: "invalid_grant" });
  expect(await first).toBeNull();
  expect(manager.authState(GOOGLE_ACCOUNT_KEY, resource)).toBe("needs-sign-in");
});
