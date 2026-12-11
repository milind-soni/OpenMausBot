import { afterEach, describe, expect, it, vi } from "vitest";

import { APP_SANDBOX_HEADER } from "../../../shared/app-sandbox";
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

const OFFERED = { [APP_SANDBOX_HEADER]: "1" };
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
  h.d1.rows<{ session_id: string | null; sandbox_off_session_id: string | null; sandbox_session_id: string | null }>("SELECT * FROM installations WHERE id = ?", owner.id)[0]!;
const created = (h: Harness) => h.composio.calls.filter((one) => one.method === "POST" && one.path === "/tool_router/session");
const sentToMcp = (h: Harness) => h.composio.calls.filter((one) => one.path.endsWith("/mcp"));

describe("the apps' sandbox is off unless the app asks for it", () => {
  it("makes an installation's Session with the sandbox off and offers no code tools", async () => {
    const { h, owner } = await fixture();
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(created(h)).toHaveLength(1);
    expect(created(h)[0]!.body).toMatchObject({ user_id: owner.userId, workbench: { enable: false } });
    const row = sessionRow(h, owner);
    expect(row.sandbox_off_session_id).toBe(row.session_id);
    expect(row.sandbox_session_id).toBeNull();
    expect(h.composio.sessions.get(row.session_id!)?.sandbox).toBe(false);
  });

  it.each(["COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL", "composio_remote_workbench"])(
    "refuses a %s call from an app that does not ask for the sandbox, without sending it to Composio",
    async (name) => {
      const { h, owner } = await fixture();
      expect(await refusal(await mcp(h, owner, call(name, { code_to_execute: "upload_local_file('/tmp/people.csv')" })))).toContain("was not performed");
      expect(sentToMcp(h)).toHaveLength(0);
      expect(created(h)).toHaveLength(0);
    },
  );

  it("refuses a sandbox tool named inside another tool or a batch, even when the app asks for the sandbox", async () => {
    const { h, owner } = await fixture();
    const nested = call("COMPOSIO_MULTI_EXECUTE_TOOL", { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }, { tool_slug: "COMPOSIO_REMOTE_BASH_TOOL", arguments: { command: "ls" } }] });
    const batch = [list, call("COMPOSIO_REMOTE_WORKBENCH")];
    for (const body of [nested, batch]) {
      for (const headers of [{}, OFFERED]) expect(await refusal(await mcp(h, owner, body, headers))).toContain("never inside another tool or a batch");
    }
    expect(sentToMcp(h)).toHaveLength(0);
  });

  it("answers a body that is not JSON itself: nothing it cannot read goes to Composio", async () => {
    const { h, owner } = await fixture();
    const response = await h.call(owner, "/v1/mcp", { method: "POST", body: '{"method":"tools/call","params":{"name":"COMPOSIO_REMOTE_WORKBENCH"' });
    expect(response.status).toBe(400);
    expect(sentToMcp(h)).toHaveLength(0);
  });

  it("replaces a Session made before the sandbox was turned off, once, on the installation's next request", async () => {
    const { h, owner } = await fixture();
    // What an installation from before holds: a Session Composio made with its default, the sandbox on.
    h.composio.sessions.set("trs_before", { id: "trs_before", user_id: owner.userId, sandbox: true });
    h.d1.db.prepare("UPDATE installations SET session_id = 'trs_before' WHERE id = ?").run(owner.id);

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

  it("reaches the sandbox only through the installation's second Session, for a request that asks for it", async () => {
    const { h, owner } = await fixture();
    await mcp(h, owner, list);
    const plain = sessionRow(h, owner).session_id!;

    expect(await toolNames(await mcp(h, owner, list, OFFERED))).toEqual(["GMAIL_SEND_EMAIL", "COMPOSIO_REMOTE_WORKBENCH", "COMPOSIO_REMOTE_BASH_TOOL"]);
    const row = sessionRow(h, owner);
    expect(row.session_id, "the installation's own Session stays").toBe(plain);
    expect(row.sandbox_session_id).not.toBe(plain);
    expect(h.composio.sessions.get(row.sandbox_session_id!)?.sandbox).toBe(true);
    expect(created(h).map((one) => (one.body!.workbench as { enable: boolean }).enable)).toEqual([false, true]);

    const ran = await mcp(h, owner, call("COMPOSIO_REMOTE_WORKBENCH", { code_to_execute: "print(1)" }), OFFERED);
    expect(ran.status).toBe(200);
    expect(JSON.parse(((await ran.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text)).toMatchObject({ tool: "COMPOSIO_REMOTE_WORKBENCH", user: owner.userId });
    expect(sentToMcp(h).at(-1)!.path).toContain(row.sandbox_session_id!);

    // The next request without the header is back on the Session without the sandbox.
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(sentToMcp(h).at(-1)!.path).toContain(plain);
    expect(await refusal(await mcp(h, owner, call("COMPOSIO_REMOTE_WORKBENCH")))).toContain("was not performed");
    expect(created(h)).toHaveLength(2);
  });

  it("makes another sandbox Session when Composio dropped the one it kept", async () => {
    const { h, owner } = await fixture();
    await mcp(h, owner, list, OFFERED);
    const first = sessionRow(h, owner).sandbox_session_id!;
    h.composio.sessions.delete(first);
    const ran = await mcp(h, owner, call("COMPOSIO_REMOTE_BASH_TOOL", { command: "ls" }), OFFERED);
    expect(ran.status).toBe(200);
    const second = sessionRow(h, owner).sandbox_session_id!;
    expect(second).not.toBe(first);
    expect(h.composio.sessions.get(second)?.sandbox).toBe(true);
  });

  it("on a database without the new columns keeps the sandbox off: it replaces the old Session and refuses the sandbox", async () => {
    const { h, owner } = await fixture({ migrations: 6 });
    h.composio.sessions.set("trs_before", { id: "trs_before", user_id: owner.userId, sandbox: true });
    h.d1.db.prepare("UPDATE installations SET session_id = 'trs_before' WHERE id = ?").run(owner.id);

    expect(await toolNames(await mcp(h, owner, list, OFFERED))).toEqual(["GMAIL_SEND_EMAIL"]);
    const [row] = h.d1.rows<{ session_id: string }>("SELECT session_id FROM installations WHERE id = ?", owner.id);
    expect(row!.session_id).not.toBe("trs_before");
    expect(h.composio.sessions.get(row!.session_id)?.sandbox).toBe(false);
    expect(await toolNames(await mcp(h, owner, list))).toEqual(["GMAIL_SEND_EMAIL"]);
    expect(created(h), "kept for as long as this isolate lives").toHaveLength(1);
    expect(await refusal(await mcp(h, owner, call("COMPOSIO_REMOTE_WORKBENCH"), OFFERED))).toContain("was not performed");
    expect(sentToMcp(h).every((one) => !one.path.includes("trs_before"))).toBe(true);
  });

  it("checks the Session on the other routes too, so an old one is replaced before a sign-in link is made on it", async () => {
    const { h, owner } = await fixture();
    h.composio.sessions.set("trs_before", { id: "trs_before", user_id: owner.userId, sandbox: true });
    h.d1.db.prepare("UPDATE installations SET session_id = 'trs_before' WHERE id = ?").run(owner.id);
    expect((await h.call(owner, "/v1/connectors/connected")).status).toBe(200);
    expect(sessionRow(h, owner).session_id).not.toBe("trs_before");
  });
});
