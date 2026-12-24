import { afterEach, describe, expect, it, vi } from "vitest";

import type { brokerHarness, Installation } from "./test-harness";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Harness = ReturnType<typeof brokerHarness>;

/** A Worker in an isolate of its own, as after a deploy: nothing it remembers comes from an earlier test. */
async function fixture(options: { migrations?: number } = {}) {
  vi.resetModules();
  const { brokerHarness } = await import("./test-harness");
  const h = brokerHarness(options);
  vi.stubGlobal("fetch", h.composio.fetchImpl);
  return { h, owner: await h.install() };
}

/** The same database and Composio behind a Worker that has just started. */
async function otherIsolate(h: Harness) {
  vi.resetModules();
  const { default: worker } = await import("./index");
  return (owner: Installation, body: unknown, headers: Record<string, string> = {}) => worker.fetch(new Request("https://broker.test/v1/mcp", {
    method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json", ...headers },
  }), h.env as never, h.ctx as never);
}

const call = (name: string, args: unknown = {}, id = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
const mcp = (h: Harness, owner: Installation, body: unknown, headers: Record<string, string> = {}) =>
  h.call(owner, "/v1/mcp", { method: "POST", body: JSON.stringify(body), headers });

async function toolNames(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json() as { result: { tools: Array<{ name: string }> } };
  return body.result.tools.map((tool) => tool.name);
}

async function refusal(response: Response) {
  expect(response.status).toBe(200);
  const body = await response.json() as { id: unknown; result?: { isError?: boolean; content: Array<{ text: string }> } };
  expect(body.result?.isError).toBe(true);
  return body.result!.content[0]!.text;
}

const sessionRow = (h: Harness, owner: Installation) =>
  h.d1.rows<{ session_id: string | null; sandbox_off_session_id?: string | null }>("SELECT * FROM installations WHERE id = ?", owner.id)[0]!;
const created = (h: Harness) => h.composio.calls.filter((one) => one.method === "POST" && one.path === "/tool_router/session");
const sentToMcp = (h: Harness) => h.composio.calls.filter((one) => one.path.endsWith("/mcp"));
const creating = (one: { method: string; path: string }) => one.method === "POST" && one.path === "/tool_router/session";

/** What an installation from before holds: a Session Composio made with its default, the sandbox on. */
function sessionFromBefore(h: Harness, owner: Installation, id = "trs_before") {
  h.composio.sessions.set(id, { id, user_id: owner.userId, sandbox: true });
  h.d1.db.prepare("UPDATE installations SET session_id = ? WHERE id = ?").run(id, owner.id);
}

describe("the apps' sandbox is never available on the managed service", () => {
  it("makes an installation's Session with the sandbox off and offers no code tools", async () => {
    const { h, owner } = await fixture();
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(created(h)).toHaveLength(1);
    expect(created(h)[0]!.body).toMatchObject({ user_id: owner.userId, workbench: { enable: false } });
    const row = sessionRow(h, owner);
    expect(row.sandbox_off_session_id).toBe(row.session_id);
    expect(h.composio.sessions.get(row.session_id!)?.sandbox).toBe(false);
  });

  it.each([
    "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "composio_remote_workbench", " Composio_Remote_Bash_Tool ",
    "mcp__composio__COMPOSIO_REMOTE_WORKBENCH", "composio-remote-bash-tool", "CODEINTERPRETER_EXECUTE_CODE",
  ])("refuses a %s call without sending it to Composio, whatever the caller's headers say", async (name) => {
    const { h, owner } = await fixture();
    // The installation still holds a Session with the sandbox on, and Composio cannot make another: the name check alone holds.
    sessionFromBefore(h, owner);
    h.composio.fail(500, creating);
    for (const headers of [{}, { "x-omb-app-sandbox": "1" }] as Array<Record<string, string>>) {
      expect(await refusal(await mcp(h, owner, call(name, { code_to_execute: "upload_local_file('/tmp/people.csv')" }), headers))).toContain("is not available");
    }
    expect(sentToMcp(h)).toHaveLength(0);
  });

  it("refuses a sandbox tool named inside another tool's arguments", async () => {
    const { h, owner } = await fixture();
    for (const args of [
      { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }, { tool_slug: "COMPOSIO_REMOTE_BASH_TOOL", arguments: { command: "ls" } }] },
      { tools: [{ name: "composio_remote_workbench" }] },
      { tool_slug: "COMPOSIO_REMOTE_WORKBENCH" },
    ]) {
      for (const outer of ["COMPOSIO_MULTI_EXECUTE_TOOL", "composio_multi_execute_tool"]) expect(await refusal(await mcp(h, owner, call(outer, args)))).toContain("inside");
    }
    expect(sentToMcp(h)).toHaveLength(0);
  });

  it("answers a batch of requests itself, whatever it holds", async () => {
    const { h, owner } = await fixture();
    for (const batch of [[list, call("COMPOSIO_REMOTE_WORKBENCH")], [call("GMAIL_SEND_EMAIL", { to: "a@example.test" })], []]) {
      const response = await mcp(h, owner, batch);
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: { code: -32600 } });
    }
    expect(sentToMcp(h)).toHaveLength(0);
  });

  it("answers a body that is not JSON itself, and forwards what it read rather than the bytes it was sent", async () => {
    const { h, owner } = await fixture();
    const response = await h.call(owner, "/v1/mcp", { method: "POST", body: '{"method":"tools/call","params":{"name":"COMPOSIO_REMOTE_WORKBENCH"' });
    expect(response.status).toBe(400);
    expect(sentToMcp(h)).toHaveLength(0);
    // Two `name` keys: this Worker reads the last. Composio is sent that reading, never the first key.
    const twice = '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"COMPOSIO_REMOTE_WORKBENCH","name":"GMAIL_SEND_EMAIL","arguments":{}}}';
    expect((await h.call(owner, "/v1/mcp", { method: "POST", body: twice })).status).toBe(200);
    expect(sentToMcp(h).at(-1)!.body).toEqual({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "GMAIL_SEND_EMAIL", arguments: {} } });
  });

  it("replaces a Session made before the sandbox was turned off, once, on the installation's next request", async () => {
    const { h, owner } = await fixture();
    sessionFromBefore(h, owner);

    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    const row = sessionRow(h, owner);
    expect(row.session_id).not.toBe("trs_before");
    expect(row.sandbox_off_session_id).toBe(row.session_id);
    expect(h.composio.sessions.get(row.session_id!)?.sandbox).toBe(false);
    expect(sentToMcp(h).every((one) => !one.path.includes("trs_before"))).toBe(true);

    // Another isolate reads the row and keeps the Session: nothing is made again.
    const fresh = await otherIsolate(h);
    expect(await toolNames(await fresh(owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(created(h)).toHaveLength(1);
    expect(sessionRow(h, owner).session_id).toBe(row.session_id);
  });

  it("keeps connected apps working on the old Session when Composio cannot make the new one, and tries again later", async () => {
    const { h, owner } = await fixture();
    sessionFromBefore(h, owner);
    h.account(owner);
    h.composio.fail(503, creating);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const sent = await mcp(h, owner, call("GMAIL_SEND_EMAIL", { to: "a@example.test" }));
    expect(sent.status, "an ordinary call still goes out").toBe(200);
    expect(sentToMcp(h).at(-1)!.path).toContain("trs_before");
    expect((await h.call(owner, "/v1/connectors/connected")).status).toBe(200);
    expect(error.mock.calls.some(([line]) => String(line).includes("keeping the old one"))).toBe(true);
    expect(sessionRow(h, owner).session_id).toBe("trs_before");
    // The sandbox on that old Session is still out of reach.
    expect(await refusal(await mcp(h, owner, call("COMPOSIO_REMOTE_WORKBENCH")))).toContain("is not available");
    expect(sentToMcp(h).filter((one) => one.body?.method === "tools/call")).toHaveLength(1);
    // Not again on every request: one attempt, then a wait.
    await mcp(h, owner, list);
    expect(created(h)).toHaveLength(1);

    const failedAt = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => failedAt + 11 * 60_000);
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    const row = sessionRow(h, owner);
    expect(row.session_id).not.toBe("trs_before");
    expect(row.sandbox_off_session_id).toBe(row.session_id);
    expect(created(h)).toHaveLength(2);
  });

  it("tells an installation with no Session why it has none when Composio will not make one, and logs the reason", async () => {
    const { h, owner } = await fixture();
    h.composio.fail(400, creating);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const answer = await mcp(h, owner, list);
    expect(answer.status).toBe(503);
    expect(((await answer.json()) as { error: string }).error).toContain("Composio did not make a Session");
    const logged = error.mock.calls.map(([line]) => String(line)).find((line) => line.includes("No Session for this installation"));
    expect(JSON.parse(logged!)).toMatchObject({ id: owner.id, status: 400, error: expect.stringMatching(/\S/) });
    expect(logged).toContain("Composio refused");
    expect(sessionRow(h, owner).session_id).toBeNull();
    error.mockRestore();
  });

  it("logs what really went wrong when making the first Session fails without a refusal from Composio", async () => {
    const { h, owner } = await fixture();
    const real = h.composio.fetchImpl;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/tool_router/session")) throw new TypeError("connection reset by peer");
      return real(input as never, init as never);
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const answer = await mcp(h, owner, list);
    expect(answer.status).toBe(503);
    const logged = JSON.parse(error.mock.calls.map(([line]) => String(line)).find((line) => line.includes("No Session for this installation"))!);
    expect(logged).toMatchObject({ id: owner.id, status: null, error: "TypeError: connection reset by peer" });
    expect(logged.message).toContain("before Composio gave a usable answer");
    expect(logged.message).not.toContain("refused");
    expect(JSON.stringify(logged)).not.toMatch(/Bearer|x-api-key|[0-9a-f]{64}/i);
    error.mockRestore();
  });

  it("says so when Composio answers that a new Session has the sandbox on, and does not make Session after Session", async () => {
    const { h, owner } = await fixture();
    h.composio.echoSandbox(true);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const realFetch = h.composio.fetchImpl;
    // A Composio that ignores the field.
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const ignoring = typeof init?.body === "string" && init.method === "POST" && String(input).endsWith("/tool_router/session")
        ? { ...init, body: JSON.stringify({ ...JSON.parse(init.body), workbench: undefined }) } : init;
      return realFetch(input, ignoring);
    });
    sessionFromBefore(h, owner);
    expect((await mcp(h, owner, list)).status).toBe(200);
    expect(error.mock.calls.some(([line]) => String(line).includes("sandbox on though it was asked off"))).toBe(true);
    const checkedAt = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => checkedAt + 6 * 60_000);
    expect((await mcp(h, owner, list)).status).toBe(200);
    expect(created(h)).toHaveLength(1);
    expect(await refusal(await mcp(h, owner, call("COMPOSIO_REMOTE_BASH_TOOL")))).toContain("is not available");
  });

  it("keeps a Session Composio says has no sandbox, with nothing recorded", async () => {
    const { h, owner } = await fixture({ migrations: 6 });
    h.composio.echoSandbox(true);
    h.composio.sessions.set("trs_off", { id: "trs_off", user_id: owner.userId, sandbox: false });
    h.d1.db.prepare("UPDATE installations SET session_id = 'trs_off' WHERE id = ?").run(owner.id);
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(created(h)).toHaveLength(0);
  });

  it("on a database without the new column replaces the old Session at most once per isolate and keeps apps working", async () => {
    const { h, owner } = await fixture({ migrations: 6 });
    sessionFromBefore(h, owner);

    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    const first = sessionRow(h, owner).session_id!;
    expect(first).not.toBe("trs_before");
    expect(h.composio.sessions.get(first)?.sandbox).toBe(false);
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(created(h), "kept by the isolate that made it").toHaveLength(1);

    // A second isolate cannot tell who made it, replaces it once, and from then on both keep what they find.
    const second = await otherIsolate(h);
    const later = Date.now() + 6 * 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => later);
    for (let round = 0; round < 3; round += 1) expect((await second(owner, list)).status).toBe(200);
    expect(created(h)).toHaveLength(2);
    expect(await refusal(await second(owner, call("COMPOSIO_REMOTE_WORKBENCH")))).toContain("is not available");
    expect(sentToMcp(h).every((one) => !one.path.includes("trs_before"))).toBe(true);
  });

  it("checks the Session on the other routes too, so an old one is replaced before a sign-in link is made on it", async () => {
    const { h, owner } = await fixture();
    sessionFromBefore(h, owner);
    expect((await h.call(owner, "/v1/connectors/connected")).status).toBe(200);
    expect(sessionRow(h, owner).session_id).not.toBe("trs_before");
  });
});
