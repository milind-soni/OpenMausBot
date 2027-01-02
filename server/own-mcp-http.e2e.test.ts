import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-omb.ts";

it("gives an engine that takes MCP servers by URL OpenMausBot's own tools as endpoints, no proxy process each, every one listed and callable", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, ["customAcp", "omp"]);
  const { url, dataDir, logPath } = fixture.info;
  const evidence: unknown[] = [{ fixture: fixture.info }];
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(200);
    return result;
  };
  let bot!: { id: string; threadId: string; activeTaskId?: string };
  const cli = async (...args: string[]) => {
    const result = await runControlOmb([...args, "--url", url]) as any;
    evidence.push({ command: args, result });
    return result;
  };
  const dump = join(dataDir, "engine-launch.json");
  const calls = join(dataDir, "engine-calls.json");
  // customAcp keeps OpenMausBot's own servers as stdio proxies; OMP reaches MCP servers by URL.
  const engines = { stdio: { instanceId: "myAgent", model: "fixture-fast" }, http: { instanceId: "omp", model: "fake-model" } };
  const engine = async (mode: string, http = true) => {
    const selection = http ? engines.http : engines.stdio;
    const wrapper = join(dataDir, `engine-${mode}-${http ? "http" : "stdio"}.mjs`);
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      `process.env.FAKE_ACP_MODE = ${JSON.stringify(mode)};`,
      ...(http ? ['process.env.FAKE_ACP_MCP_TRANSPORTS = "http";'] : []),
      `process.env.FAKE_ACP_DUMP = ${JSON.stringify(dump)};`,
      `process.env.FAKE_ACP_MCP_CALLS_FILE = ${JSON.stringify(calls)};`,
      `await import(${JSON.stringify(new URL("./testing/fake-acp-cli.ts", import.meta.url).href)});`,
    ].join("\n"), { mode: 0o700 });
    await api("PATCH", `/api/instances/${selection.instanceId}`, { cli: wrapper });
    await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: selection });
  };
  try {
    expect((await cli("doctor")).ok).toBe(true);
    bot = (await cli("new-bot", "--name", "Own tools")).bot;
    const threadId = bot.activeTaskId ?? bot.threadId;
    const turn = async (text: string) => {
      await cli("send", "--bot", bot.id, "--task", threadId, "--text", text);
      expect((await cli("wait", "--bot", bot.id, "--task", threadId, "--timeout", "40")).status).toBe("settled");
      const messages = (await cli("messages", "--bot", bot.id, "--task", threadId)).messages as Array<{ role: string; text?: string }>;
      return messages.filter((message) => message.role === "bot" && !message.text?.startsWith("[digest]")).at(-1)?.text ?? "";
    };

    type Sent = Array<{ name: string; type?: string; url?: string; command?: string; args?: string[] }>;
    const ownProxy = (server: Sent[number]) => (server.args ?? []).some((arg) => /(?:agents-proxy|harness-mcp-proxy)\.[jt]s$/.test(arg));
    const lists = (text: string) => Object.fromEntries(text.trim().split("\n").map((line) => line.split(": "))
      .map(([name, tools]) => [name, tools!.split(",").sort()])) as Record<string, string[]>;

    // The same bot over the stdio proxies, as an agent that does not take MCP servers by URL gets them.
    await engine("mcp-tools", false);
    const overStdio = lists(await turn("List your tools."));
    const stdioSent = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as Sent;
    expect(stdioSent.filter(ownProxy).map((server) => server.name)).toEqual(expect.arrayContaining(["agents", "data"]));

    await engine("mcp-tools");
    const overUrl = lists(await turn("List your tools."));
    const sent = JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as Sent;
    evidence.push({ stdioSent: stdioSent.map(({ name, type, command }) => ({ name, type, command })), sent: sent.map(({ name, type, url, command }) => ({ name, type, url, command })) });
    // None of OpenMausBot's own servers is a process any more: each is this server's endpoint, with every tool it listed before.
    expect(sent.filter(ownProxy)).toEqual([]);
    const own = sent.filter((server) => server.type === "http");
    expect(own.map((server) => server.name).sort()).toEqual(stdioSent.filter(ownProxy).map((server) => server.name).sort());
    for (const server of own) expect(server.url).toBe(`${url}/api/internal/mcp-http/${server.name}`);
    // A server that failed to list shows as "<name> failed" in both, which a comparison by name alone would miss.
    expect(Object.keys(overStdio).sort()).toEqual(stdioSent.map((server) => server.name).sort());
    expect(Object.keys(overUrl).sort()).toEqual(sent.map((server) => server.name).sort());
    for (const server of own) expect(overUrl[server.name], server.name).toEqual(overStdio[server.name]);
    expect(overUrl.agents).toEqual(expect.arrayContaining(["list_bots"]));
    expect(overUrl.data).toEqual(expect.arrayContaining(["data_sql"]));

    await engine("mcp-calls");
    writeFileSync(calls, JSON.stringify([
      { server: "agents", name: "list_bots", arguments: {} },
      { server: "data", name: "data_sql", arguments: { sql: "SELECT 41 + 1 AS answer", limit: 1 } },
    ]));
    const called = await turn("Call them.");
    expect(called).toContain("list_bots: ");
    expect(called).toMatch(/data_sql: .*42/s);
    expect((JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as Sent).filter(ownProxy)).toEqual([]);
    evidence.push({ called });

    // The app gives every message an id, and with one a follow-up is checked for feedback before the bot may save. This
    // engine has no one-off text call for that check: what the person asks it to keep is saved at the first try.
    writeFileSync(calls, JSON.stringify([
      { server: "agents", name: "memory_update", arguments: { action: "append", text: "The person's sister is called Ana." } },
    ]));
    const asked = "Remember that my sister is called Ana.";
    const posted = await fetch(`${url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json", origin: url },
      body: JSON.stringify({ threadId, text: asked, sendId: randomUUID() }), signal: AbortSignal.timeout(30_000) });
    expect(posted.ok, await posted.text()).toBe(true);
    expect((await cli("wait", "--bot", bot.id, "--task", threadId, "--timeout", "40")).status).toBe("settled");
    const rows = (await api("GET", `/api/threads/${threadId}/messages?limit=20`)).messages as Array<{ role: string; kind: string; text?: string; skipMemoryCapture?: boolean }>;
    const last = rows.filter((row) => row.kind === "text").slice(-2);
    expect(last.map((row) => row.role)).toEqual(["user", "bot"]);
    expect(last[0]!.text).toBe(asked);
    expect(last[1]!.text).toContain("Memory updated");
    expect(last.some((row) => row.skipMemoryCapture)).toBe(false);
  } finally {
    const evidencePath = `${logPath}.own-mcp.json`;
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    console.info(JSON.stringify({ logPath, evidencePath }));
    await fixture.close();
  }
}, 120_000);
