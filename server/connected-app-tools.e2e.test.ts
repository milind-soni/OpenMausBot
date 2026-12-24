import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-omb.ts";
import { startFakeConnectedApps } from "./testing/fake-connected-apps.ts";

type Bridge = { command: string; args: string[]; env: Record<string, string> };

/** Starts a mounted connected-apps bridge the way the engine would and asks it for its tools and one call. */
async function ask(bridge: Bridge, call: { name: string; arguments: Record<string, unknown> }) {
  const child: ChildProcessWithoutNullStreams = spawn(bridge.command, [...(bridge.command === process.execPath ? ["--experimental-strip-types", "--no-warnings"] : []), ...bridge.args], {
    env: { ...process.env, ...bridge.env }, stdio: "pipe",
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = async (id: number, method: string, params?: unknown) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    return JSON.parse((await lines.next()).value as string);
  };
  try {
    await request(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "engine", version: "1" } });
    const listed = await request(2, "tools/list");
    if (!listed.result) throw new Error(`tools/list: ${JSON.stringify(listed).slice(0, 500)} via ${bridge.command} ${bridge.args.join(" ")}`);
    const names: string[] = listed.result.tools.map((tool: { name: string }) => tool.name);
    const answer = await request(3, "tools/call", call);
    return { names, answer };
  } finally {
    child.kill("SIGKILL");
  }
}

/** The app's HTTP API at `url`, expecting `expected` back. */
const apiOn = (url: string) => async (method: string, path: string, body?: unknown, expected = 200) => {
  const response = await fetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(expected);
  return result;
};

const acpBridge = (entry: { command: string; args: string[]; env: Array<{ name: string; value: string }> }): Bridge =>
  ({ command: entry.command, args: entry.args, env: Object.fromEntries(entry.env.map(({ name, value }) => [name, value])) });

it("a bot given Gmail by its app switch reaches gmail.search_emails by name on Claude and on an ACP engine alike", async () => {
  const apps = await startFakeConnectedApps();
  apps.emails.push({ messageId: "m-ada", threadId: "t-ada", messageTimestamp: new Date().toISOString(), subject: "Q3 numbers", sender: "Ada <ada@example.test>", preview: { body: "Here they are" } });
  const scratch = mkdtempSync(join(tmpdir(), "omb-app-tools-"));
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({
    ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token,
    FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate, FAKE_ACP_HANG_ON: "Find Ada's mail again",
  }, undefined, undefined, undefined, undefined, undefined, ["cline"]);
  const api = apiOn(fixture.info.url);
  try {
    const bot = (await api("POST", "/api/bots", { name: "Paul" }, 201)).bot;
    // The record an Apps switch left before it also wrote the tool list: Gmail on by scope, no tool granted.
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true, connectorTools: {}, connectorScopes: { apps: { gmail: "read", googlecalendar: "read" } } });
    const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")).find((row: any) => row.id === bot.id);
    expect(saved.connectorTools).toEqual({ gmail: { tools: "*" }, googlecalendar: { tools: "*" } });

    const send = async (text: string, sendId: string) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId }, 202);
    await send("Find Ada's mail", "app-tools-e2e-send-0001");
    let claudeDump: any;
    await expect.poll(() => {
      try { claudeDump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return false; }
      return Boolean(claudeDump.mcpConfig?.mcpServers?.composio);
    }, { timeout: 20_000 }).toBe(true);
    const onClaude = await ask(claudeDump.mcpConfig.mcpServers.composio, { name: "gmail.search_emails", arguments: { query: "from:ada@example.test" } });
    expect(onClaude.names).toEqual(expect.arrayContaining(["gmail.search_emails", "gmail.read_email", "gmail.read_email_thread", "googlecalendar.list_events"]));
    expect(onClaude.names, "a read-only app offers no tool that writes").not.toContain("gmail.send_email");
    expect(JSON.parse(onClaude.answer.result.content[0].text).messages[0]).toMatchObject({ messageId: "m-ada", subject: "Q3 numbers" });
    expect(apps.calls.at(-1)).toMatchObject({ tool: "GMAIL_FETCH_EMAILS", arguments: { user_id: "me", query: "from:ada@example.test" } });
    writeFileSync(gate, "");
    await expect.poll(async () => (await api("GET", `/api/threads/${bot.threadId}/messages`)).messages
      .some((message: any) => message.role === "bot" && String(message.text).startsWith("reply to:")), { timeout: 20_000 }).toBe(true);

    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "cline", model: "cline-default" } });
    await send("Find Ada's mail again", "app-tools-e2e-send-0002");
    const mounts = `${join(fixture.info.dataDir, "cline-launch.json")}.mcp.json`;
    await expect.poll(() => existsSync(mounts), { timeout: 20_000 }).toBe(true);
    const composio = (JSON.parse(readFileSync(mounts, "utf8")) as any[]).find((entry) => entry.name === "composio");
    const onAcp = await ask(acpBridge(composio), { name: "gmail_search_emails", arguments: { query: "from:ada@example.test" } });
    const plain = (names: string[]) => names.filter((name) => /^(gmail|googlecalendar)[._]/.test(name)).map((name) => name.replace(".", "_")).sort();
    expect(plain(onAcp.names), "the same tools under the same names").toEqual(plain(onClaude.names));
    expect(onAcp.names).toContain("gmail_search_emails");
    expect(JSON.parse(onAcp.answer.result.content[0].text).messages[0]).toMatchObject({ messageId: "m-ada" });
  } finally {
    await fixture.close();
    await apps.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

it("a bot with HighLevel read only runs HighLevel's reads, which name the resource before the verb, and is refused its writes", async () => {
  const apps = await startFakeConnectedApps();
  apps.connected = { highlevel_mcp: true };
  const scratch = mkdtempSync(join(tmpdir(), "omb-app-tools-"));
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({
    ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token, FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
  });
  const api = apiOn(fixture.info.url);
  try {
    const bot = (await api("POST", "/api/bots", { name: "Boomer" }, 201)).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true, connectorTools: { highlevel_mcp: { tools: "*" } }, connectorScopes: { apps: { highlevel_mcp: "read" } } });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "List the pipelines", sendId: "highlevel-read-e2e-0001" }, 202);
    let dump: any;
    await expect.poll(() => {
      try { dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return false; }
      return Boolean(dump.mcpConfig?.mcpServers?.composio);
    }, { timeout: 20_000 }).toBe(true);
    const run = (tool_slug: string) => ask(dump.mcpConfig.mcpServers.composio, { name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug, arguments: {} }] } });
    for (const slug of ["HIGHLEVEL_MCP_CONTACTS_GET_CONTACTS", "HIGHLEVEL_MCP_OPPORTUNITIES_GET_PIPELINES", "HIGHLEVEL_MCP_OPPORTUNITIES_SEARCH_OPPORTUNITY"]) {
      const { answer } = await run(slug);
      expect(JSON.stringify(answer), slug).not.toContain("would write");
      expect(apps.calls.at(-1)).toMatchObject({ tool: slug });
    }
    const before = apps.calls.length;
    const { answer } = await run("HIGHLEVEL_MCP_CONTACTS_UPDATE_CONTACT");
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0].text).toContain("would write to it");
    expect(apps.calls.length, "the write never reached the app").toBe(before);
    writeFileSync(gate, "");
  } finally {
    await fixture.close();
    await apps.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

it("a bot's Google Drive upload of a file in its working folder reaches Composio as an uploaded file; another path goes as it is and a hidden file is refused", async () => {
  const apps = await startFakeConnectedApps();
  apps.connected = { googledrive: true };
  const scratch = mkdtempSync(join(tmpdir(), "omb-app-tools-"));
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({
    ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token, FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
  });
  const api = apiOn(fixture.info.url);
  try {
    const bot = (await api("POST", "/api/bots", { name: "Drive" }, 201)).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true, connectorTools: { googledrive: { tools: "*" } } });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Put the report in my Drive", sendId: "drive-upload-e2e-0001" }, 202);
    let dump: any;
    await expect.poll(() => {
      try { dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return false; }
      return Boolean(dump.mcpConfig?.mcpServers?.composio);
    }, { timeout: 20_000 }).toBe(true);
    const report = join(fixture.info.dataDir, "workspaces", bot.id, "report.pdf");
    writeFileSync(report, "%PDF-1.4 the report");
    const upload = (file: string) => ask(dump.mcpConfig.mcpServers.composio, {
      name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: file } }] },
    });

    const { answer } = await upload(report);
    expect(answer.result.isError, JSON.stringify(answer)).not.toBe(true);
    expect(apps.uploads).toHaveLength(1);
    expect(apps.uploads[0]!.request).toMatchObject({ toolkit_slug: "googledrive", tool_slug: "GOOGLEDRIVE_UPLOAD_FILE", filename: "report.pdf", mimetype: "application/pdf" });
    expect(apps.uploads[0]!.bytes?.toString()).toBe("%PDF-1.4 the report");
    expect(apps.calls.at(-1)).toMatchObject({ tool: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: { name: "report.pdf", mimetype: "application/pdf", s3key: "fake-files/1" } } });

    // A path that is not one of the bot's files goes to the app as it is: only Composio can say what it means there.
    const outside = join(scratch, "elsewhere.pdf");
    writeFileSync(outside, "not the bot's");
    const passed = (await upload(outside)).answer;
    expect(passed.result.isError).not.toBe(true);
    expect(apps.calls.at(-1)).toMatchObject({ tool: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: outside } });
    expect(apps.uploads).toHaveLength(1);

    // A hidden folder, even inside the bot's own folder, never goes out.
    const hidden = join(fixture.info.dataDir, "workspaces", bot.id, ".secrets", "token.txt");
    mkdirSync(dirname(hidden), { recursive: true });
    writeFileSync(hidden, "secret");
    const before = apps.calls.length;
    const refused = (await upload(hidden)).answer;
    expect(refused.result.isError).toBe(true);
    expect(refused.result.content[0].text).toContain("hidden folder or in the app's own data");
    expect(refused.result.content[0].text).toContain("Nothing was written to Google Drive");
    expect(apps.calls.length, "the call never reached Composio").toBe(before);
    expect(apps.uploads).toHaveLength(1);
    writeFileSync(gate, "");
  } finally {
    await fixture.close();
    await apps.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

it("a file the person attached in chat reaches Composio as an uploaded file, until another conversation names it too", async () => {
  const apps = await startFakeConnectedApps();
  apps.connected = { googledrive: true };
  const scratch = mkdtempSync(join(tmpdir(), "omb-app-tools-"));
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({
    ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token, FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
  });
  const api = apiOn(fixture.info.url);
  try {
    // The composer's way: the bytes go to /api/files, and the message names the stored file in an <attached-file> tag.
    const stored = await fetch(`${fixture.info.url}/api/files?name=report.pdf`, {
      method: "POST", headers: { "content-type": "application/pdf", origin: fixture.info.url }, body: "%PDF-1.4 the attached report",
    });
    expect(stored.status).toBe(201);
    const { path } = await stored.json() as { path: string };
    const tag = `<attached-file path="${path}" name="report.pdf" />`;
    const bot = (await api("POST", "/api/bots", { name: "Drive" }, 201)).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true, connectorTools: { googledrive: { tools: "*" } } });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Put this in my Drive\n\n${tag}`, sendId: "drive-attached-e2e-0001" }, 202);
    let dump: any;
    await expect.poll(() => {
      try { dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return false; }
      return Boolean(dump.mcpConfig?.mcpServers?.composio);
    }, { timeout: 20_000 }).toBe(true);
    const upload = () => ask(dump.mcpConfig.mcpServers.composio, {
      name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: path } }] },
    });

    expect((await upload()).answer.result.isError).not.toBe(true);
    expect(apps.uploads).toHaveLength(1);
    expect(apps.uploads[0]!.bytes?.toString()).toBe("%PDF-1.4 the attached report");
    expect(apps.calls.at(-1)).toMatchObject({ tool: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: { name: "report.pdf", s3key: "fake-files/1" } } });

    // A tag is text anyone can type: once another conversation names the same stored file, neither one's tag counts.
    const other = (await api("POST", "/api/bots", { name: "Other" }, 201)).bot;
    await api("POST", `/api/bots/${other.id}/messages`, { threadId: other.threadId, text: `Send this on\n\n${tag}`, sendId: "drive-attached-e2e-0002" }, 202);
    expect((await upload()).answer.result.isError).not.toBe(true);
    expect(apps.calls.at(-1)).toMatchObject({ tool: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: path } });
    expect(apps.uploads).toHaveLength(1);
    writeFileSync(gate, "");
  } finally {
    await fixture.close();
    await apps.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

it("a file someone else attached and has not sent yet does not go out on a tag another person types", async () => {
  const apps = await startFakeConnectedApps();
  apps.connected = { googledrive: true };
  const scratch = mkdtempSync(join(tmpdir(), "omb-app-tools-"));
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({
    ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token, FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
  });
  const api = apiOn(fixture.info.url);
  const attach = async (body: string, headers: Record<string, string>) => {
    const stored = await fetch(`${fixture.info.url}/api/files?name=report.pdf`, { method: "POST", headers: { "content-type": "application/pdf", ...headers }, body });
    expect(stored.status).toBe(201);
    return (await stored.json() as { path: string }).path;
  };
  try {
    // Another person, on a paired device, attaches a file and has not sent their message yet: no message names it.
    const { code } = await api("POST", "/api/auth/pairing", { label: "Someone else", scopes: ["client"] });
    const { token } = await api("POST", "/api/auth/pair", { code });
    const theirs = await attach("%PDF-1.4 someone else's, not sent yet", { authorization: `Bearer ${token}` });
    const mine = await attach("%PDF-1.4 my own", { origin: fixture.info.url });

    const bot = (await api("POST", "/api/bots", { name: "Drive" }, 201)).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true, connectorTools: { googledrive: { tools: "*" } } });
    const tags = [theirs, mine].map((path) => `<attached-file path="${path}" name="report.pdf" />`).join("\n");
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Put these in my Drive\n\n${tags}`, sendId: "drive-attached-e2e-0003" }, 202);
    let dump: any;
    await expect.poll(() => {
      try { dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return false; }
      return Boolean(dump.mcpConfig?.mcpServers?.composio);
    }, { timeout: 20_000 }).toBe(true);
    const upload = (file: string) => ask(dump.mcpConfig.mcpServers.composio, {
      name: "COMPOSIO_MULTI_EXECUTE_TOOL", arguments: { tools: [{ tool_slug: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: file } }] },
    });

    expect((await upload(theirs)).answer.result.isError).not.toBe(true);
    expect(apps.uploads, "someone else's file was staged").toHaveLength(0);
    expect(apps.calls.at(-1)).toMatchObject({ tool: "GOOGLEDRIVE_UPLOAD_FILE", arguments: { file_to_upload: theirs } });

    // The sender's own upload, tagged in the same message, still goes.
    expect((await upload(mine)).answer.result.isError).not.toBe(true);
    expect(apps.uploads).toHaveLength(1);
    expect(apps.uploads[0]!.bytes?.toString()).toBe("%PDF-1.4 my own");
    writeFileSync(gate, "");
  } finally {
    await fixture.close();
    await apps.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

it("a bot in a room receives the composio connected apps instructions and connector scopes", async () => {
  const apps = await startFakeConnectedApps();
  apps.connected = { gmail: true };
  const scratch = mkdtempSync(join(tmpdir(), "omb-app-tools-"));
  const gate = join(scratch, "finish");
  const fixture = await launchVerificationServer({
    ...process.env, OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token,
    FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
  });
  const api = apiOn(fixture.info.url);
  try {
    const bot = (await api("POST", "/api/bots", { name: "RoomBot" }, 201)).bot;
    await api("PATCH", `/api/bots/${bot.id}`, { composio: true, connectorTools: { gmail: { tools: "*" } }, connectorScopes: { apps: { gmail: "read" } } });
    const channel = (await api("POST", "/api/groups", {
      name: "App room",
      memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "mentions" } },
    }, 201)).group;

    await api("POST", `/api/groups/${channel.id}/messages`, { text: "@RoomBot check inbox" }, 202);
    let dump: any;
    await expect.poll(() => {
      try { dump = JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return false; }
      return Boolean(dump.systemPrompt);
    }, { timeout: 20_000 }).toBe(true);

    const system = String(dump.systemPrompt ?? "");
    expect(system).toContain("gmail.search_emails");
    expect(system).toContain("This bot may use only these connected apps: gmail (read only)");
    expect(system).toContain("COMPOSIO_SEARCH_TOOLS");
    writeFileSync(gate, "");
  } finally {
    await fixture.close();
    await apps.close();
    rmSync(scratch, { recursive: true, force: true });
  }
}, 120_000);

