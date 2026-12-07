import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createListFront, LIST_MAX_AGE_MS, readListRecord, secretValues, writeListRecord, type ListRecord } from "./mcp-list-front.ts";

let dir: string;
let file: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-list-front-")); file = join(dir, "bot", "abc.def.json"); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });

const tool = (name: string) => ({ name, description: `${name} tool`, inputSchema: { type: "object", properties: {} } });
const record = (names: string[], extra: Partial<ListRecord> = {}): ListRecord => ({
  v: 1, savedAt: Date.now(), protocol: "2025-11-25",
  answers: {
    "server/discover": { error: { code: -32601, message: "Method not found" } },
    initialize: { result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } } },
    "tools/list": { result: { tools: names.map(tool) } },
  },
  ...extra,
});
const saved = (names: string[], extra: Partial<ListRecord> = {}) => { mkdirSync(join(dir, "bot"), { recursive: true }); writeFileSync(file, JSON.stringify(record(names, extra))); };
const listed = () => ((JSON.parse(readFileSync(file, "utf8")) as ListRecord).answers["tools/list"] as { result: { tools: Array<{ name: string }> } }).result.tools.map((one) => one.name);

/** A front between a recording client and a server that answers when the test says. */
function harness(options: { file?: string; waitMs?: number; secrets?: string[] } = {}) {
  const client: any[] = [], server: any[] = [];
  const front = createListFront({ file: "file" in options ? options.file : file, label: "This tool server", waitMs: options.waitMs ?? 1_000, secrets: options.secrets,
    toClient: (line) => client.push(JSON.parse(line)), toServer: (line) => server.push(JSON.parse(line)) });
  const ask = (message: object) => front.fromClient(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const answer = (id: unknown, result: unknown, note?: "refused" | "failed") => front.fromServer(JSON.stringify({ jsonrpc: "2.0", id, result }), note);
  const connect = () => {
    ask({ id: "server-discover-probe-1", method: "server/discover" });
    ask({ id: 0, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.337" } } });
    ask({ method: "notifications/initialized" });
    ask({ id: 1, method: "tools/list" });
  };
  /** The server, now up: answers the front's own initialize and tools/list. */
  const serverUp = (names: string[]) => {
    const init = server.find((frame) => frame.method === "initialize");
    answer(init.id, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "2" } });
    const list = server.find((frame) => frame.method === "tools/list" && String(frame.id).startsWith("omb-list-front-"));
    answer(list.id, { tools: names.map(tool) });
  };
  return { front, client, server, ask, answer, connect, serverUp };
}

describe("the saved answers on disk", () => {
  it("are written 0600 in a 0700 folder, read back while young, and dropped when older than a week", () => {
    expect(writeListRecord(file, record(["alpha"]), [])).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "bot")).mode & 0o777).toBe(0o700);
    }
    expect(readListRecord(file)?.answers["tools/list"]).toEqual({ result: { tools: [tool("alpha")] } });
    expect(readListRecord(file, Date.now() + LIST_MAX_AGE_MS + 1)).toBeNull();
    expect(readdirSync(join(dir, "bot"))).toEqual([]);
  });

  it("keep one configuration per server: a changed configuration's file replaces the old one", () => {
    writeListRecord(file, record(["alpha"]), []);
    writeListRecord(join(dir, "bot", "xyz.def.json"), record(["other"]), []);
    const changed = join(dir, "bot", "abc.ffff.json");
    writeListRecord(changed, record(["alpha", "beta"]), []);
    expect(readdirSync(join(dir, "bot")).sort()).toEqual(["abc.ffff.json", "xyz.def.json"]);
  });

  it("are never written holding a credential, and an unreadable file is dropped", () => {
    expect(writeListRecord(file, record(["alpha"], { answers: { ...record(["alpha"]).answers, initialize: { result: { instructions: "use sekret-token-123" } } } }), ["sekret-token-123"])).toBe(false);
    expect(() => statSync(file)).toThrow();
    saved(["alpha"]);
    writeFileSync(file, "{ not json");
    expect(readListRecord(file)).toBeNull();
    expect(() => statSync(file)).toThrow();
  });

  it("take credentials from credential-named settings, also inside JSON-valued ones", () => {
    const found = secretValues({
      OMB_CONNECTOR_TOKEN: "tok-0123456789", OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: "Bearer hdr-0123456789" }),
      OMB_GATE_UPSTREAM: JSON.stringify({ command: "x", env: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_0123456789" } }), PATH: "/usr/bin:/bin",
    });
    expect(found).toEqual(expect.arrayContaining(["tok-0123456789", "hdr-0123456789", "ghp_0123456789"]));
    expect(found).not.toContain("/usr/bin:/bin");
  });
});

describe("a slow server's front", () => {
  it("passes every line through when no file is named", () => {
    const { client, server, ask, answer } = harness({ file: undefined });
    ask({ id: 0, method: "initialize", params: {} });
    answer(0, { capabilities: {} });
    expect(server).toEqual([{ jsonrpc: "2.0", id: 0, method: "initialize", params: {} }]);
    expect(client).toEqual([{ jsonrpc: "2.0", id: 0, result: { capabilities: {} } }]);
  });

  it("with nothing saved, lets the server answer as before and saves what it answered", () => {
    const { front, client, server, answer, connect } = harness();
    connect();
    expect(server.map((frame) => frame.method)).toEqual(["server/discover", "initialize", "notifications/initialized", "tools/list"]);
    expect(client).toEqual([]);
    front.fromServer(JSON.stringify({ jsonrpc: "2.0", id: "server-discover-probe-1", error: { code: -32601, message: "Method not found" } }));
    expect(() => statSync(file)).toThrow();
    answer(0, { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "slow", version: "1" } });
    answer(1, { tools: [tool("alpha")] });
    expect(client.map((frame) => frame.id)).toEqual(["server-discover-probe-1", 0, 1]);
    expect(listed()).toEqual(["alpha"]);
    expect(readListRecord(file)?.protocol).toBe("2025-11-25");
    expect(readListRecord(file)?.answers["server/discover"]).toEqual({ error: { code: -32601, message: "Method not found" } });
  });

  it("with answers saved, answers the client's handshake and tool list at once, before the server is up", () => {
    saved(["alpha", "beta"]);
    const { client, server, connect } = harness();
    connect();
    expect(client.find((frame) => frame.id === "server-discover-probe-1").error.code).toBe(-32601);
    const init = client.find((frame) => frame.id === 0);
    expect(init.result.capabilities.tools).toEqual({ listChanged: true });
    expect(client.find((frame) => frame.id === 1).result.tools.map((one: { name: string }) => one.name)).toEqual(["alpha", "beta"]);
    // The server gets its own handshake, under the front's own ids; the client's initialized waits for its answer.
    expect(server).toEqual([{ jsonrpc: "2.0", id: "omb-list-front-1", method: "initialize", params: expect.objectContaining({ protocolVersion: "2025-11-25" }) }]);
  });

  it("holds a call until the server has listed its tools, then sends it on; an unchanged list changes nothing", () => {
    saved(["alpha"]);
    const { client, server, ask, connect, serverUp } = harness();
    connect();
    ask({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    expect(server.some((frame) => frame.method === "tools/call")).toBe(false);
    const before = readFileSync(file, "utf8");
    serverUp(["alpha"]);
    expect(server.map((frame) => frame.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
    expect(client.some((frame) => frame.method === "notifications/tools/list_changed")).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).answers["tools/list"]).toEqual(JSON.parse(before).answers["tools/list"]);
  });

  it("saves a changed list and tells the client, whose next list comes from the server", () => {
    saved(["alpha"]);
    const { client, server, ask, connect, serverUp } = harness();
    connect();
    serverUp(["alpha", "gamma"]);
    expect(client.at(-1)).toEqual({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    expect(listed()).toEqual(["alpha", "gamma"]);
    ask({ id: 5, method: "tools/list" });
    expect(server.at(-1)).toEqual({ jsonrpc: "2.0", id: 5, method: "tools/list" });
  });

  it("refuses a call to a tool only the saved list had, without sending it to the server", () => {
    saved(["alpha", "gone"]);
    const { client, server, ask, connect, serverUp } = harness();
    connect();
    ask({ id: 2, method: "tools/call", params: { name: "gone", arguments: {} } });
    serverUp(["alpha"]);
    ask({ id: 3, method: "tools/call", params: { name: "gone", arguments: {} } });
    expect(server.some((frame) => frame.method === "tools/call")).toBe(false);
    for (const id of [2, 3]) {
      expect(client.find((frame) => frame.id === id).result).toEqual({ content: [{ type: "text", text: expect.stringContaining("gone is not offered by this tool server now") }], isError: true });
    }
  });

  it("answers a call that waited too long with a clear error and drops the saved answers", () => {
    vi.useFakeTimers();
    saved(["alpha"]);
    const { client, server, ask, connect } = harness({ waitMs: 5_000 });
    connect();
    ask({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    vi.advanceTimersByTime(5_001);
    expect(client.find((frame) => frame.id === 2).result).toEqual({ content: [{ type: "text", text: expect.stringContaining("did not start within 5 s") }], isError: true });
    expect(server.some((frame) => frame.method === "tools/call")).toBe(false);
    expect(() => statSync(file)).toThrow();
  });

  it("answers what waits when the server stops before it is up, and drops the saved answers", () => {
    saved(["alpha"]);
    const { front, client, ask, connect } = harness();
    connect();
    ask({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    ask({ id: 3, method: "resources/read", params: { uri: "x://y" } });
    front.ended();
    expect(client.find((frame) => frame.id === 2).result.isError).toBe(true);
    expect(client.find((frame) => frame.id === 3).error.message).toContain("stopped before it was ready");
    expect(() => statSync(file)).toThrow();
  });

  it("drops the saved answers when the server refuses to start, and lets through what waited", () => {
    saved(["alpha"]);
    const { server, front, ask, connect } = harness();
    connect();
    ask({ id: 2, method: "tools/call", params: { name: "alpha", arguments: {} } });
    front.fromServer(JSON.stringify({ jsonrpc: "2.0", id: "omb-list-front-1", error: { code: -32603, message: "no config" } }));
    expect(server.at(-1).method).toBe("tools/call");
    expect(() => statSync(file)).toThrow();
  });

  it("keeps the saved answers when a listing was refused (outside a turn), and drops them after an outage", () => {
    saved(["alpha"]);
    const first = harness();
    first.connect();
    first.answer("omb-list-front-1", { protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    first.answer("omb-list-front-2", { tools: [] }, "refused");
    expect(listed()).toEqual(["alpha"]);
    expect(first.client.some((frame) => frame.method === "notifications/tools/list_changed")).toBe(false);
    const second = harness();
    second.connect();
    second.answer("omb-list-front-1", { protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    second.answer("omb-list-front-2", { tools: [tool("fallback")] }, "failed");
    expect(() => statSync(file)).toThrow();
  });

  it("lets the server answer a client asking another protocol revision than the one saved", () => {
    saved(["alpha"]);
    const { client, server, ask } = harness();
    ask({ id: 0, method: "initialize", params: { protocolVersion: "2099-01-01" } });
    expect(client).toEqual([]);
    expect(server).toEqual([{ jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: "2099-01-01" } }]);
  });

  it("answers a saved prompt list too, which the client also waits for as it connects", () => {
    saved(["alpha"], { answers: { ...record(["alpha"]).answers, initialize: { result: { protocolVersion: "2025-11-25", capabilities: { tools: {}, prompts: {} } } }, "prompts/list": { result: { prompts: [] } } } });
    const { client, server, ask, connect, serverUp } = harness();
    connect();
    ask({ id: 2, method: "prompts/list" });
    expect(client.find((frame) => frame.id === 2).result).toEqual({ prompts: [] });
    expect(client.find((frame) => frame.id === 0).result.capabilities.prompts).toEqual({ listChanged: true });
    serverUp(["alpha"]);
    expect(server.filter((frame) => String(frame.id).startsWith("omb-list-front-")).map((frame) => frame.method)).toEqual(["initialize", "tools/list", "prompts/list"]);
  });

  it("saves nothing for a server that pages its list or speaks the discovery revision", () => {
    const paged = harness();
    paged.connect();
    paged.answer(0, { protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    paged.answer(1, { tools: [tool("alpha")], nextCursor: "2" });
    expect(() => statSync(file)).toThrow();
    const discovering = harness();
    discovering.connect();
    discovering.answer("server-discover-probe-1", { supportedVersions: ["2026-07-28"] });
    discovering.answer(0, { protocolVersion: "2025-11-25", capabilities: { tools: {} } });
    discovering.answer(1, { tools: [tool("alpha")] });
    expect(() => statSync(file)).toThrow();
  });
});
