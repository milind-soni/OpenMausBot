import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";
import { catalogServer } from "./testing/cua-driver-tools.ts";
import { startFakeConnectedApps } from "./testing/fake-connected-apps.ts";
import { removeTempDir } from "./testing/cleanup.ts";

type ChatHistory = { messages: { role: string; kind: string; text: string }[] };

async function lastAnswer(url: string, threadId: string) {
  const response = await fetch(url + "/api/threads/" + threadId + "/messages");
  expect(response.status).toBe(200);
  const { messages } = await response.json() as ChatHistory;
  return messages.findLast(row => row.role === "bot" && row.kind === "text")?.text;
}

it.each([
  { provider: "customAcp", instanceId: "myAgent", model: "agent-default", file: "custom-acp-launch" },
  { provider: "hermes", instanceId: "hermes", model: "hermes-default", file: "hermes-launch" },
] as const)("switches $provider between harnesses with the same tool catalog and separate prompt context", async ({ provider, instanceId, model, file }) => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, [provider]);
  const { url, dataDir } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const dump = (suffix: string) => readFileSync(join(dataDir, file + ".json." + suffix), "utf8");
  try {
    const wrapper = join(dataDir, "list-tools.mjs");
    writeFileSync(wrapper, [`#!${process.execPath}`, 'process.env.FAKE_ACP_MODE = "mcp-tools";',
      `await import(${JSON.stringify(new URL("./testing/fake-acp-cli.ts", import.meta.url).href)});`].join("\n"), { mode: 0o700 });
    const configured = await fetch(url + "/api/instances/" + instanceId, { method: "PATCH",
      headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify({ cli: wrapper }) });
    expect(configured.status).toBe(200);
    const { bot } = await control("new-bot", "--name", "Scout");
    const threadId = bot.activeTaskId ?? bot.threadId;
    const patch = async (body: Record<string, unknown>, status = 200) => {
      const res = await fetch(url + "/api/bots/" + bot.id, { method: "PATCH",
        headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body) });
      const result = await res.json() as { bot?: { acpHarness?: string }; error?: string };
      expect(res.status, JSON.stringify(result)).toBe(status);
      return result.bot;
    };
    const dataContext = { cardId: "c_12", draftSql: "select 42" };
    const turn = async (text: string, context?: typeof dataContext) => {
      const sent = await fetch(url + "/api/bots/" + bot.id + "/messages", {
        method: "POST", headers: { origin: url, "content-type": "application/json" },
        body: JSON.stringify({ threadId, text, dataContext: context }),
      });
      expect(sent.status, await sent.text()).toBe(202);
      expect((await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "25")).status).toBe("settled");
      return JSON.parse(dump("prompts.jsonl").trim().split("\n").at(-1)!);
    };
    await patch({ acpHarness: "wrong" }, 400);
    await patch({ acpHarness: "agent" }, 400);
    await patch({ modelSelection: { instanceId, model }, computer: "off", browser: false, soul: "Use the golden notebook." });
    const managed = await turn("first managed turn");
    const catalog = await lastAnswer(url, threadId);
    expect(catalog).toContain("coordinate_bots");
    expect(catalog).toContain("trigger_info");
    expect(dump("prompt.json")).toContain("golden notebook");
    const toolServers = () => (JSON.parse(dump("mcp.json")) as { name: string }[]).map(server => server.name).sort();
    const managedTools = toolServers();
    expect(managedTools).toContain("agents");
    expect(await patch({ acpHarness: "agent" })).toMatchObject({ acpHarness: "agent" });
    await patch({ modelSelection: bot.modelSelection }, 400);
    const native = await turn("just these words", dataContext);
    expect(native.pid).not.toBe(managed.pid);
    expect(JSON.parse(dump("prompt.json"))).toEqual([{ type: "text", text: "just these words" }]);
    expect(toolServers()).toEqual(managedTools);
    expect(await lastAnswer(url, threadId)).toEqual(catalog);
    await patch({ acpHarness: "agent" });
    expect(await turn("next message")).toMatchObject({ sessionId: native.sessionId, pid: native.pid });
    expect(JSON.parse(dump("prompt.json"))).toEqual([{ type: "text", text: "next message" }]);
    const preview = await fetch(url + "/api/bots/" + bot.id + "/system-prompt");
    expect(await preview.json()).toMatchObject({ sections: [], totalBytes: 0 });
    const upload = await fetch(url + "/api/files?name=proof.txt", {
      method: "POST", headers: { origin: url, "content-type": "application/octet-stream" }, body: "Attachment proof",
    });
    expect(upload.status).toBe(201);
    const uploaded = await upload.json() as { path: string };
    const attachment = `Read this file.\n<attached-file path="${uploaded.path}" name="proof.txt" />`;
    await turn(attachment);
    expect(JSON.parse(dump("prompt.json"))).toEqual([{ type: "text", text: attachment }]);
    await patch({ acpHarness: "mausbot" });
    expect((await turn("last managed turn", { cardId: "c_13", draftSql: "select 43" })).pid).not.toBe(native.pid);
    expect(dump("prompt.json")).toContain("select 43");
    expect(dump("prompt.json")).not.toContain(dataContext.draftSql);
    expect(dump("prompt.json")).toContain("golden notebook");
    expect(dump("prompt.json")).not.toContain("just these words");
    const history = await (await fetch(url + "/api/threads/" + threadId + "/messages", { headers: { origin: url } })).json() as { messages: { role: string; text: string; dataContext?: typeof dataContext }[] };
    expect(history.messages.find(row => row.text === "just these words")?.dataContext).toEqual(dataContext);
    expect(history.messages.filter(row => row.role === "user").map(row => row.text))
      .toEqual(["first managed turn", "just these words", "next message", attachment, "last managed turn"]);
  } finally {
    await fixture.close();
  }
}, 90_000);

it.each([
  { updateBotDefault: false, language: "ko", guidance: "이 대화에서 메시지를 다시 보내면 새 세션이 시작돼요." },
  { updateBotDefault: true, language: "en", guidance: "Send your message again in this chat to start a new session." },
])("explains how to resend after an incompatible model switch (updateBotDefault=$updateBotDefault)", async ({ updateBotDefault, language, guidance }) => {
  const reply = "The new model received your message.";
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_REPLIES: JSON.stringify([reply]) }, undefined, undefined, undefined, undefined, undefined, ["hermes"]);
  const { url } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const request = (path: string, method: string, body: object) => fetch(url + path, {
    method, headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const { bot } = await control("new-bot", "--name", "Scout");
    const path = "/api/bots/" + bot.id, threadId = bot.activeTaskId ?? bot.threadId;
    const send = (text: string) => request(path + "/messages", "POST", { text, threadId });
    const settle = () => control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "25");
    expect((await request("/api/config", "PATCH", { language })).status).toBe(200);
    expect((await request(path, "PATCH", { acpHarness: "agent", modelSelection: { instanceId: "hermes", model: "hermes-default" } })).status).toBe(200);
    expect((await send("first turn")).status).toBe(202);
    expect((await settle()).status).toBe("settled");
    expect((await request(path + "/tasks/" + threadId, "PATCH", { modelSelection: bot.modelSelection, updateBotDefault })).status).toBe(200);
    const refused = await send("continue here");
    expect(refused.status).toBe(409);
    const { error } = await refused.json() as { error: string };
    expect(error).toContain("MausBot");
    expect(error).toContain(guidance);
    expect(error).toContain("Hermes Agent");
    const selectModel = (modelSelection: typeof bot.modelSelection) => request(path + "/tasks/" + threadId, "PATCH", { modelSelection, updateBotDefault: true });
    expect((await selectModel({ instanceId: "hermes", model: "hermes-default" })).status).toBe(200);
    expect((await request(path, "PATCH", { acpHarness: "mausbot" })).status).toBe(200);
    expect((await selectModel(bot.modelSelection)).status).toBe(200);
    expect((await send("continue here")).status).toBe(202);
    expect((await settle()).status).toBe("settled");
    expect(await lastAnswer(url, threadId)).toBe(reply);
  } finally {
    await fixture.close();
  }
}, 90_000);

it.skipIf(process.platform === "win32")("uses permitted built-in and custom tools, runs an automation and receives a handoff with the Hermes harness", async () => {
  const catalog = catalogServer(["agent_browser_get_title"]);
  const binaryPath = join(catalog.dir, "agent-browser.mjs");
  writeFileSync(binaryPath, [
    `#!${process.execPath}`,
    'if (process.argv.includes("mcp")) {',
    `  process.env.CATALOG_TOOLS = ${JSON.stringify(catalog.server.env.CATALOG_TOOLS)};`,
    `  await import("./catalog.mjs");`,
    '} else console.log(JSON.stringify({ success: true, data: { sessions: [] } }));',
  ].join("\n"), { mode: 0o700 });
  const desktop = process.platform === "darwin";
  const record = join(catalog.dir, "cua.json");
  writeFileSync(record, JSON.stringify({ mode: "embedded", status: "ready", socketPath: join(catalog.dir, "cua.sock"),
    mcpCommand: fileURLToPath(new URL("./testing/fake-cua-driver.ts", import.meta.url)), mcpArgs: ["mcp"], mcpEnv: {} }));
  const apps = await startFakeConnectedApps();
  apps.emails.push({ messageId: "fixture-73", threadId: "fixture-inbox", subject: "Fixture delivery note",
    messageTimestamp: new Date().toISOString(), sender: "Ada <ada@example.test>", preview: { body: "Fixture only" } });
  const fixture = await launchVerificationServer({ OMB_COMPOSIO_BROKER_URL: apps.url, OMB_COMPOSIO_BROKER_TOKEN: apps.token,
    FAKE_CLAUDE_REPLIES: JSON.stringify(["The fixture checksum is 7319."]),
    ...(desktop ? { OMB_TEST_DESKTOP_CUA_CONNECTION: record } : {}) }, undefined, undefined,
    { binaryPath, executablePath: binaryPath }, undefined, undefined, ["hermes"]);
  const { url, dataDir } = fixture.info;
  const control = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const patch = async (path: string, body: object) => {
    const res = await fetch(url + path, { method: "PATCH", headers: { origin: url, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(res.status, await res.text()).toBe(200);
  };
  try {
    const calls = join(dataDir, "screen-calls.json"), wrapper = join(dataDir, "hermes-screens.mjs");
    writeFileSync(wrapper, [`#!${process.execPath}`, 'import { readFileSync } from "node:fs";',
      `process.env.FAKE_ACP_MCP_CALLS_FILE = ${JSON.stringify(calls)};`,
      'if (JSON.parse(readFileSync(process.env.FAKE_ACP_MCP_CALLS_FILE, "utf8")).length) process.env.FAKE_ACP_MODE = "mcp-calls";',
      `await import(${JSON.stringify(new URL("./testing/fake-acp-cli.ts", import.meta.url).href)});`,
    ].join("\n"), { mode: 0o700 });
    await patch("/api/instances/hermes", { cli: wrapper });
    await patch("/api/config", { features: { browser: true } });
    const imported = await fetch(url + "/api/mcp/servers/import", { method: "POST", headers: { origin: url, "content-type": "application/json" },
      body: JSON.stringify({ json: JSON.stringify({ notes: { ...catalog.server, env: { CATALOG_TOOLS: JSON.stringify(["read_notes"]) } } }) }) });
    expect(imported.status).toBe(201);
    await patch("/api/mcp/servers/notes", { enabled: true });
    const { bot } = await control("new-bot", "--name", "Screen reader");
    const threadId = bot.activeTaskId ?? bot.threadId;
    await patch("/api/bots/" + bot.id, { modelSelection: { instanceId: "hermes", model: "hermes-default" },
      acpHarness: "agent", computer: null, browserProfile: "guest", browser: true,
      composio: true, connectorScopes: { apps: { gmail: "read" } } });
    const turn = async (text: string) => {
      await control("send", "--bot", bot.id, "--task", threadId, "--text", text);
      expect((await control("wait", "--bot", bot.id, "--task", threadId, "--timeout", "30")).status).toBe("settled");
      const mounts = JSON.parse(readFileSync(join(dataDir, "hermes-launch.json.mcp.json"), "utf8")) as { name: string }[];
      return mounts.map(server => server.name).sort();
    };
    writeFileSync(calls, JSON.stringify([
      { server: "agents", name: "list_bots", arguments: {} },
      { server: "notes", name: "read_notes", arguments: {} },
      { server: "composio", name: "gmail_search_emails", arguments: { query: "from:ada@example.test" } },
      { server: "agents", name: "trigger", arguments: { action: "create", when: "schedule", name: "Fixture hourly check",
        instructions: "Report the fixture status.", schedule: { type: "interval", everyMinutes: 60 } } },
      { server: "browser", name: "agent_browser_get_title", arguments: {} },
      ...(desktop ? [{ server: "computer", name: "list_apps", arguments: {} }] : []),
    ]));
    const mounted = await turn("Read the screen");
    expect(mounted).toEqual(expect.arrayContaining(desktop ? ["agents", "browser", "computer"] : ["agents", "browser"]));
    const withoutScreen = mounted.filter(name => name !== "browser" && name !== "computer");
    const answer = await lastAnswer(url, threadId);
    expect(answer).toContain("Fixture Starter");
    expect(answer).toContain("ran read_notes");
    expect(answer).toContain("Fixture delivery note");
    expect(apps.calls).toContainEqual(expect.objectContaining({ tool: "GMAIL_FETCH_EMAILS" }));
    expect(answer).toContain("ran agent_browser_get_title");
    if (desktop) expect(answer).toContain("TextEdit");
    writeFileSync(calls, "[]");
    const routines = async () => {
      const response = await fetch(url + "/api/routines");
      return await response.json() as { routines: { id: string; name: string }[]; runs: { id: string; status: string }[] };
    };
    const monitor = (await routines()).routines.find(item => item.name === "Fixture hourly check");
    if (!monitor) throw new Error("The hourly automation was not created");
    expect(monitor).toMatchObject({ botId: bot.id, enabled: true });
    const started = await fetch(url + "/api/routines/" + monitor.id + "/run", { method: "POST", headers: { origin: url } });
    expect(started.status).toBe(201);
    const { run } = await started.json() as { run: { id: string } };
    await expect.poll(async () => (await routines()).runs.find(item => item.id === run.id)?.status, { timeout: 15_000 }).toBe("completed");
    await patch("/api/bots/" + bot.id, { toolScope: { deny: ["mcp:browser:*", "mcp:computer:*"] } });
    expect(await turn("Continue with restricted tools")).toEqual(withoutScreen);
    await patch("/api/bots/" + bot.id, { toolScope: null, browser: false, computer: "off" });
    expect(await turn("Continue without a screen")).toEqual(withoutScreen);
    await patch("/api/bots/" + bot.id, { toolScope: { deny: ["mcp:notes:*"] } });
    expect(await turn("Continue without notes")).toEqual(withoutScreen.filter(name => name !== "notes"));
    writeFileSync(calls, JSON.stringify([{ server: "agents", name: "coordinate_bots", arguments: {
      bot_ids: ["Fixture Starter"], message: "Report the fixture result", done_when: "The fixture status is known",
    } }]));
    await patch("/api/bots/" + bot.id, { toolScope: null });
    await control("send", "--bot", bot.id, "--task", threadId, "--text", "Ask the fixture teammate.");
    const returnedPrompt = () => JSON.parse(readFileSync(join(dataDir, "hermes-launch.json.prompt.json"), "utf8"))[0].text;
    await expect.poll(returnedPrompt, { timeout: 15_000 }).toContain("The fixture checksum is 7319.");
    expect(returnedPrompt()).toContain("information only");
  } finally {
    await fixture.close();
    await apps.close();
    await removeTempDir(catalog.dir);
  }
}, 90_000);
