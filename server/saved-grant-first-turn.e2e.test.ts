// The real server on a fake Claude: a saved "Always allow" in the form an earlier version wrote answers in the first turn
// after the move to the present form, in a direct chat whose thread alone holds it and in a room whose bot does.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../scripts/control-omb.ts";
import { waitForExit } from "./testing/cleanup.ts";

const LEDGER = { command: process.execPath, args: ["--experimental-strip-types", fileURLToPath(new URL("./testing/fake-mcp-server.ts", import.meta.url))] };
const earlierGrant = (tool: string) => {
  const started = { args: LEDGER.args, command: LEDGER.command, env: { OMB_MCP_RESTART: "1" } };
  return `provider-tool:claude:ledger:${tool}:${createHash("sha256").update(JSON.stringify(started)).digest("hex").slice(0, 16)}`;
};

it("allows a tool saved in the earlier form in the first turn, in a direct chat and in a room", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "hang" });
  const { url, dataDir } = fixture.info;
  const dump = join(dataDir, "fake-claude-dump.json"), botsFile = join(dataDir, "bots.json"), configFile = join(dataDir, "config.json");
  const sockets: Socket[] = [];
  let server: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const saved = (botId: string) => JSON.parse(readFileSync(botsFile, "utf8")).find((bot: any) => bot.id === botId);
  const newBot = async (name: string) => {
    const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask" });
    return bot;
  };
  /** Sends a message and answers what the turn it starts is told when it asks for `tool`: its reply, or "asked the person". */
  const firstTurn = async (path: string, threadId: string, tool: string) => {
    rmSync(dump, { force: true });
    await api("POST", path, { threadId, text: "Read my ledger." });
    await expect.poll(() => existsSync(dump), { timeout: 20_000 }).toBe(true);
    const socket = connect(JSON.parse(readFileSync(dump, "utf8")).askSocket as string);
    sockets.push(socket);
    let reply = "";
    socket.on("data", (chunk) => { reply += chunk; });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write(`${JSON.stringify({ t: "ask", id: `ask-${tool}`, tool: `mcp__ledger__${tool}`, input: {} })}\n`);
    let outcome = "";
    await expect.poll(async () => {
      const { messages } = await api("GET", `/api/threads/${threadId}/messages?limit=50`);
      outcome = reply.includes("\n") ? JSON.parse(reply.split("\n")[0]!).behavior
        : messages.some((message: any) => message.card?.requestId && !message.card.answered) ? "asked the person" : "";
      return outcome;
    }, { timeout: 20_000 }).not.toBe("");
    return outcome;
  };
  try {
    const direct = await newBot("Wren"), member = await newBot("Finch");
    const { group } = await api("POST", "/api/groups", { name: "Ledger room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    await waitForExit(fixture.child, { signal: "SIGTERM" });

    const config = JSON.parse(readFileSync(configFile, "utf8"));
    writeFileSync(configFile, JSON.stringify({ ...config, mcpServers: { ledger: { ...LEDGER, env: {}, enabled: true } } }));
    const bots = JSON.parse(readFileSync(botsFile, "utf8")) as any[];
    bots.find((bot) => bot.id === direct.id).tasks.find((task: any) => task.threadId === direct.threadId).alwaysAllow = [earlierGrant("list_entries")];
    bots.find((bot) => bot.id === member.id).alwaysAllow = [earlierGrant("list_entries")];
    writeFileSync(botsFile, JSON.stringify(bots));
    server = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
      cwd: fileURLToPath(new URL("..", import.meta.url)), env: verificationServerEnvironment({ FAKE_CLAUDE_MODE: "hang" }, dataDir, Number(new URL(url).port)), stdio: "ignore",
    });
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: 20_000 }).toBe(true);

    expect(await firstTurn(`/api/bots/${direct.id}/messages`, direct.threadId, "list_entries")).toBe("allow");
    expect(saved(direct.id).alwaysAllow ?? [], "the grant was the thread's alone").toEqual([]);
    expect(await firstTurn(`/api/groups/${group.id}/messages`, group.threadId, "list_entries")).toBe("allow");
    for (const keys of [saved(direct.id).tasks.find((task: any) => task.threadId === direct.threadId).alwaysAllow, saved(member.id).alwaysAllow]) {
      expect(keys).toEqual([expect.stringMatching(/^provider-tool:claude:ledger:list_entries:[a-f0-9]{16}$/)]);
      expect(keys).not.toContain(earlierGrant("list_entries"));
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    if (server) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, 120_000);
